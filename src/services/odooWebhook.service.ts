import crypto from 'crypto';
import axios from 'axios';
import { PrismaClient } from '@prisma/client';
import config from '../config';
import logger from '../utils/logger';

const prisma = new PrismaClient();

const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 2000;

export type OdooWebhookEvent =
    | 'hold.placed'
    | 'hold.failed'
    | 'option.selected'
    | 'option.released'
    | 'booking.confirmed'
    | 'booking.cancelled'
    | 'price.alert';

interface WebhookEnvelope {
    event: OdooWebhookEvent;
    timestamp: string;
    groupRef: string;
    requestRef?: number;
    salesOfferId?: number | null;
    salesOfferNumber?: string | null;
    externalRequestId?: string | null;
    [key: string]: unknown;
}

function signPayload(body: string): { signature: string; timestamp: string } {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const payload = `${timestamp}.${body}`;
    const secret = config.odooApi.sharedSecret;
    const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    return { signature, timestamp };
}

async function deliver(logId: string, url: string, body: string): Promise<boolean> {
    const { signature, timestamp } = signPayload(body);

    try {
        const response = await axios.post(url, body, {
            headers: {
                'Content-Type': 'application/json',
                'X-Signature': signature,
                'X-Timestamp': timestamp,
                'X-Idempotency-Key': logId,
            },
            timeout: 10_000,
            validateStatus: () => true,
        });

        await prisma.odooWebhookLog.update({
            where: { id: logId },
            data: {
                responseStatus: response.status,
                responseBody: typeof response.data === 'string'
                    ? response.data.slice(0, 2000)
                    : JSON.stringify(response.data).slice(0, 2000),
                lastAttemptAt: new Date(),
                deliveryStatus: response.status >= 200 && response.status < 300
                    ? 'delivered'
                    : 'retrying',
            },
        });

        return response.status >= 200 && response.status < 300;
    } catch (err: any) {
        await prisma.odooWebhookLog.update({
            where: { id: logId },
            data: {
                lastAttemptAt: new Date(),
                lastError: err.message?.slice(0, 500) ?? 'Unknown error',
                deliveryStatus: 'retrying',
            },
        });
        return false;
    }
}

/**
 * Send a webhook event to Odoo with retry and delivery tracking.
 *
 * The URL is read from the odoo_integration settings (DB-backed) with an
 * env-var fallback. If no URL is configured, the event is logged as
 * 'failed' so it can be replayed once the URL is set.
 */
export async function sendWebhook(payload: WebhookEnvelope): Promise<void> {
    const url = config.odooApi.webhookUrl;

    const body = JSON.stringify(payload);

    const log = await prisma.odooWebhookLog.create({
        data: {
            event: payload.event,
            groupRef: payload.groupRef,
            requestRef: payload.requestRef ?? null,
            payload: payload as any,
            deliveryStatus: url ? 'pending' : 'failed',
            lastError: url ? null : 'No webhook URL configured',
        },
    });

    if (!url) {
        logger.warn({ event: payload.event, groupRef: payload.groupRef },
            'Odoo webhook URL not configured — event logged but not delivered');
        return;
    }

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const ok = await deliver(log.id, url, body);
        if (ok) {
            logger.info({ event: payload.event, groupRef: payload.groupRef, attempt },
                'Odoo webhook delivered');
            return;
        }

        await prisma.odooWebhookLog.update({
            where: { id: log.id },
            data: { attempts: attempt },
        });

        if (attempt < MAX_ATTEMPTS) {
            const delay = BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
            await new Promise((r) => setTimeout(r, delay));
        }
    }

    await prisma.odooWebhookLog.update({
        where: { id: log.id },
        data: { deliveryStatus: 'failed' },
    });

    logger.error({ event: payload.event, groupRef: payload.groupRef },
        'Odoo webhook delivery failed after all attempts');
}

export default { sendWebhook };
