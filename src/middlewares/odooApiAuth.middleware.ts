import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import config from '../config';
import logger from '../utils/logger';

const prisma = new PrismaClient();

/**
 * HMAC-SHA256 authentication for Odoo → GroupHub API calls.
 *
 * Expected headers:
 *   X-Signature:       HMAC-SHA256(shared_secret, `${timestamp}.${rawBody}`)
 *   X-Timestamp:       Unix epoch seconds
 *   X-Idempotency-Key: UUID v4 (optional, for POST endpoints)
 *
 * Rejects when:
 *   - shared secret is not configured (production only)
 *   - signature is missing or invalid
 *   - timestamp is missing or outside the tolerance window (replay protection)
 */
export function verifyOdooApiSignature(req: Request, res: Response, next: NextFunction) {
    const secret = config.odooApi.sharedSecret;

    if (!secret) {
        if (config.env === 'production') {
            logger.error('ODOO_API_SHARED_SECRET is not set in production');
            return res.status(500).json({
                error: { code: 'MISCONFIGURED', message: 'API shared secret not configured' },
            });
        }
        logger.warn('ODOO_API_SHARED_SECRET not set — skipping signature verification (dev only)');
        return next();
    }

    const signature = req.headers['x-signature'] as string | undefined;
    const timestampStr = req.headers['x-timestamp'] as string | undefined;

    if (!signature || !timestampStr) {
        logger.warn({ ip: req.ip }, 'Odoo API rejected — missing X-Signature or X-Timestamp');
        return res.status(401).json({
            error: { code: 'UNAUTHORIZED', message: 'Missing X-Signature or X-Timestamp header' },
        });
    }

    const timestamp = Number(timestampStr);
    if (!Number.isFinite(timestamp)) {
        return res.status(401).json({
            error: { code: 'UNAUTHORIZED', message: 'X-Timestamp must be a numeric Unix epoch' },
        });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const tolerance = config.odooApi.timestampToleranceSec;
    if (Math.abs(nowSec - timestamp) > tolerance) {
        logger.warn({ ip: req.ip, timestamp, nowSec, tolerance }, 'Odoo API rejected — timestamp outside tolerance');
        return res.status(401).json({
            error: { code: 'UNAUTHORIZED', message: `Timestamp outside ${tolerance}s tolerance window` },
        });
    }

    const rawBody: Buffer | undefined = (req as any).rawBody;
    if (!rawBody) {
        logger.error('Odoo API rejected — rawBody not captured by express.json');
        return res.status(500).json({
            error: { code: 'SERVER_ERROR', message: 'Raw body not captured' },
        });
    }

    const payload = `${timestampStr}.${rawBody.toString('utf8')}`;
    const expectedHex = crypto.createHmac('sha256', secret).update(payload).digest('hex');

    let expected: Buffer;
    let provided: Buffer;
    try {
        expected = Buffer.from(expectedHex, 'hex');
        provided = Buffer.from(signature, 'hex');
    } catch {
        return res.status(401).json({
            error: { code: 'UNAUTHORIZED', message: 'Invalid signature encoding' },
        });
    }

    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
        logger.warn({ ip: req.ip }, 'Odoo API rejected — signature mismatch');
        return res.status(401).json({
            error: { code: 'UNAUTHORIZED', message: 'Invalid signature' },
        });
    }

    next();
}

/**
 * Idempotency middleware for Odoo API POST endpoints.
 *
 * Checks X-Idempotency-Key header. If a record exists for this key,
 * returns the stored response without re-executing the handler.
 * If not, proceeds to the handler and stores the response afterwards.
 */
export function idempotencyGuard(req: Request, res: Response, next: NextFunction) {
    const key = req.headers['x-idempotency-key'] as string | undefined;
    if (!key) return next();

    prisma.idempotencyRecord.findUnique({ where: { idempotencyKey: key } })
        .then((existing) => {
            if (existing && existing.expiresAt > new Date()) {
                return res.status(existing.statusCode).json(existing.responseBody);
            }

            const originalJson = res.json.bind(res);
            res.json = function (body: any) {
                prisma.idempotencyRecord.upsert({
                    where: { idempotencyKey: key },
                    create: {
                        idempotencyKey: key,
                        endpoint: `${req.method} ${req.path}`,
                        statusCode: res.statusCode,
                        responseBody: body,
                        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
                    },
                    update: {
                        statusCode: res.statusCode,
                        responseBody: body,
                        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
                    },
                }).catch((err) => {
                    logger.warn({ err, key }, 'Failed to store idempotency record');
                });

                return originalJson(body);
            } as any;

            next();
        })
        .catch((err) => {
            logger.warn({ err, key }, 'Idempotency lookup failed — proceeding without');
            next();
        });
}
