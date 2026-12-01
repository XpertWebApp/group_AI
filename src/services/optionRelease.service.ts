import { PrismaClient } from '@prisma/client';
import wbeBookingService from './wbeBooking.service';
import { sendWebhook } from './odooWebhook.service';
import logger from '../utils/logger';

const prisma = new PrismaClient();

/**
 * Release all booking groups whose option period has expired (P4).
 *
 * Runs on a cron schedule. For each expired hold:
 *   1. Cancel every active sub-booking via WBE
 *   2. Set group status to "released"
 *   3. Send option.released webhook to Odoo
 */
export async function releaseExpiredHolds(): Promise<{
    released: number;
    errors: number;
}> {
    const now = new Date();

    const expired = await prisma.bookingGroup.findMany({
        where: {
            holdType: 'option_hold',
            status: { in: ['held', 'selected'] },
            optionEndsAt: { lte: now },
        },
        include: { bookings: true, request: true },
    });

    if (expired.length === 0) return { released: 0, errors: 0 };

    logger.info({ count: expired.length }, 'Found expired holds to release');

    let released = 0;
    let errors = 0;

    for (const group of expired) {
        try {
            const active = group.bookings.filter(
                (b) => b.status === 'booked' || b.status === 'prebooked',
            );

            for (const booking of active) {
                try {
                    await wbeBookingService.cancel(booking.id);
                } catch (err: any) {
                    logger.error({ err, bookingId: booking.id, groupRef: group.groupReference },
                        'Failed to cancel sub-booking during auto-release');
                }
            }

            await prisma.bookingGroup.update({
                where: { id: group.id },
                data: { status: 'released', releasedAt: now },
            });

            sendWebhook({
                event: 'option.released',
                timestamp: now.toISOString(),
                groupRef: group.groupReference,
                requestRef: (group as any).request?.referenceNumber ?? undefined,
                salesOfferId: (group as any).request?.odooSalesOfferId ?? null,
                salesOfferNumber: (group as any).request?.odooSalesOfferNumber ?? null,
                externalRequestId: group.externalRequestId,
                reason: 'option_period_expired',
                optionEndsAt: group.optionEndsAt?.toISOString() ?? null,
            }).catch((err) =>
                logger.error({ err, groupRef: group.groupReference }, 'Failed to send option.released webhook'),
            );

            released++;
            logger.info({ groupRef: group.groupReference }, 'Auto-released expired hold');
        } catch (err: any) {
            errors++;
            logger.error({ err, groupRef: group.groupReference }, 'Failed to auto-release expired hold');
        }
    }

    return { released, errors };
}

export default { releaseExpiredHolds };
