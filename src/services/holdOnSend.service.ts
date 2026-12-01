import { PrismaClient } from '@prisma/client';
import groupBookingService, { GroupBookingError } from './groupBooking.service';
import { buildPassengerManifest, roomsFromBreakdown } from './passengerManifest.service';
import { sendWebhook } from './odooWebhook.service';
import config from '../config';
import logger from '../utils/logger';

const prisma = new PrismaClient();

const DEFAULT_OPTION_DAYS = 10;
const OPTION_BUFFER_HOURS = 48;

export interface HoldResult {
    hotelCode: string;
    hotelName: string | null;
    success: boolean;
    groupReference: string | null;
    groupId: string | null;
    reason?: string;
}

/**
 * Calculate the option period end date (R5).
 *
 * The option ends at the EARLIER of:
 *   (a) hold date + default option days (setting, default 10)
 *   (b) earliest supplier deadline minus buffer hours (default 48h)
 *
 * Must leave at least 1 full working day (Mon–Fri) between option end
 * and the supplier deadline.
 */
function calculateOptionEnd(
    holdDate: Date,
    supplierDeadline: Date | null,
    optionDays: number = DEFAULT_OPTION_DAYS,
    bufferHours: number = OPTION_BUFFER_HOURS,
): Date {
    const defaultEnd = new Date(holdDate.getTime() + optionDays * 24 * 60 * 60 * 1000);

    if (!supplierDeadline) return defaultEnd;

    const bufferedEnd = new Date(supplierDeadline.getTime() - bufferHours * 60 * 60 * 1000);

    // Ensure at least 1 full working day before the supplier deadline
    let workday = new Date(supplierDeadline);
    workday.setDate(workday.getDate() - 1);
    while (workday.getDay() === 0 || workday.getDay() === 6) {
        workday.setDate(workday.getDate() - 1);
    }
    // Set to start of that working day
    workday.setHours(0, 0, 0, 0);

    const earliestAllowed = workday < bufferedEnd ? workday : bufferedEnd;
    return earliestAllowed < defaultEnd ? earliestAllowed : defaultEnd;
}

/**
 * Place holds for all hotels marked holdOnSend on a proposal.
 *
 * Called from the sendProposal flow BEFORE the email is sent. If any hold
 * fails because the price increased above the offer (R16), the entire
 * send is blocked.
 *
 * Returns one result per hotel. Each result says whether the hold succeeded
 * and, if so, the group reference and option period.
 */
export async function holdHotelsOnSend(
    proposalId: string,
    sentById?: string,
): Promise<HoldResult[]> {
    const proposal = await prisma.proposal.findUnique({
        where: { id: proposalId },
        include: {
            hotels: {
                where: { deletedAt: null, holdOnSend: true },
            },
            bookingRequest: true,
        },
    });

    if (!proposal) throw new Error(`Proposal ${proposalId} not found`);
    if (!proposal.bookingRequest) throw new Error('Proposal has no booking request');

    const holdHotels = proposal.hotels;
    if (holdHotels.length === 0) return [];

    if (holdHotels.length > 2) {
        throw new GroupBookingError(
            `Only up to 2 hotels can be held per offer (R3), but ${holdHotels.length} are marked`,
            'PROPOSAL_NOT_BOOKABLE',
        );
    }

    const request = proposal.bookingRequest;
    const rooms = request.rooms as any;
    const results: HoldResult[] = [];

    for (const hotel of holdHotels) {
        const hotelRooms = rooms ?? {};
        const occupancies = roomsFromBreakdown(hotelRooms);
        const totalRooms = occupancies.length;

        if (totalRooms === 0) {
            results.push({
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName,
                success: false,
                groupReference: null,
                groupId: null,
                reason: 'No rooms on the request',
            });
            continue;
        }

        // Check if the rate is non-refundable (R3: only hold refundable rates)
        if (hotel.freeCancellation === false) {
            results.push({
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName,
                success: false,
                groupReference: null,
                groupId: null,
                reason: 'Non-refundable rate — cannot hold (R4)',
            });

            sendWebhook({
                event: 'hold.failed',
                timestamp: new Date().toISOString(),
                groupRef: '',
                requestRef: request.referenceNumber,
                salesOfferId: (request as any).odooSalesOfferId ?? null,
                salesOfferNumber: (request as any).odooSalesOfferNumber ?? null,
                externalRequestId: request.externalRequestId,
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName,
                reason: 'non_refundable',
            }).catch(() => {});

            continue;
        }

        // Build placeholder passenger manifest (R8)
        const manifest = buildPassengerManifest(occupancies);

        try {
            const group = await groupBookingService.bookGroup({
                requestId: request.id,
                proposalId: proposal.id,
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName ?? undefined,
                checkInDate: request.checkinDate,
                nights: request.nights,
                roomsRequested: totalRooms,
                quotedTotal: hotel.totalPrice ? Number(hotel.totalPrice) : undefined,
                currency: hotel.currency ?? request.currencyCode ?? 'EUR',
                rooms: manifest,
                createdById: sentById,
            });

            // Find earliest cancellation deadline among sub-bookings
            const deadlines = group.bookings
                .map((b) => b.cancellationDeadline)
                .filter((d): d is Date => d !== null);
            const earliestDeadline = deadlines.length > 0
                ? new Date(Math.min(...deadlines.map((d) => d.getTime())))
                : null;

            const optionEnd = calculateOptionEnd(new Date(), earliestDeadline);

            // Update group with Phase 2 hold metadata
            await prisma.bookingGroup.update({
                where: { id: group.id },
                data: {
                    holdType: 'option_hold',
                    status: group.roomsConfirmed > 0 ? 'held' : 'failed',
                    optionEndsAt: optionEnd,
                    supplierDeadline: earliestDeadline,
                    externalRequestId: request.externalRequestId,
                },
            });

            // Link back to the proposal hotel
            await prisma.proposalHotel.update({
                where: { id: hotel.id },
                data: { holdGroupId: group.id },
            });

            const success = group.roomsConfirmed > 0;

            results.push({
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName,
                success,
                groupReference: group.groupReference,
                groupId: group.id,
                reason: success ? undefined : (group.shortfallNote ?? 'No rooms confirmed'),
            });

            if (success) {
                const selectionLink = proposal.selectionToken
                    ? `${config.customerAppUrl}/select/${proposal.selectionToken}`
                    : null;

                sendWebhook({
                    event: 'hold.placed',
                    timestamp: new Date().toISOString(),
                    groupRef: group.groupReference,
                    requestRef: request.referenceNumber,
                    salesOfferId: (request as any).odooSalesOfferId ?? null,
                    salesOfferNumber: (request as any).odooSalesOfferNumber ?? null,
                    externalRequestId: request.externalRequestId,
                    hotelCode: hotel.hotelCode,
                    hotelName: hotel.hotelName,
                    roomsHeld: group.roomsConfirmed,
                    totalPrice: group.totalBooked ? Number(group.totalBooked) : null,
                    currency: group.currency,
                    selectionLink,
                    optionPeriod: {
                        startsAt: new Date().toISOString(),
                        endsAt: optionEnd.toISOString(),
                        supplierDeadline: earliestDeadline?.toISOString() ?? null,
                        expired: false,
                    },
                }).catch((err) => logger.error({ err }, 'Failed to send hold.placed webhook'));
            } else {
                sendWebhook({
                    event: 'hold.failed',
                    timestamp: new Date().toISOString(),
                    groupRef: group.groupReference,
                    requestRef: request.referenceNumber,
                    salesOfferId: (request as any).odooSalesOfferId ?? null,
                    salesOfferNumber: (request as any).odooSalesOfferNumber ?? null,
                    externalRequestId: request.externalRequestId,
                    hotelCode: hotel.hotelCode,
                    hotelName: hotel.hotelName,
                    reason: 'supplier_rejected',
                }).catch((err) => logger.error({ err }, 'Failed to send hold.failed webhook'));
            }
        } catch (err: any) {
            const isPriceDrift = err instanceof GroupBookingError && err.code === 'PRICE_DRIFT_EXCEEDED';

            logger.error({ err, hotelCode: hotel.hotelCode, proposalId },
                `Hold failed for ${hotel.hotelName ?? hotel.hotelCode}`);

            results.push({
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName,
                success: false,
                groupReference: null,
                groupId: null,
                reason: isPriceDrift
                    ? `Price increased above offer — hold blocked (R16). ${err.message}`
                    : err.message,
            });

            sendWebhook({
                event: isPriceDrift ? 'price.alert' : 'hold.failed',
                timestamp: new Date().toISOString(),
                groupRef: '',
                requestRef: request.referenceNumber,
                salesOfferId: (request as any).odooSalesOfferId ?? null,
                salesOfferNumber: (request as any).odooSalesOfferNumber ?? null,
                externalRequestId: request.externalRequestId,
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName,
                ...(isPriceDrift ? {
                    context: 'hold',
                    quotedPrice: (err.details as any)?.quoted,
                    currentPrice: (err.details as any)?.current,
                    difference: (err.details as any)?.current - (err.details as any)?.quoted,
                    differencePercent: (err.details as any)?.differencePercent,
                    currency: proposal.hotels[0]?.currency ?? 'EUR',
                } : {
                    reason: 'supplier_rejected',
                }),
            }).catch(() => {});

            // R16: If price increased, the entire offer send should be blocked
            if (isPriceDrift) {
                throw err;
            }
        }
    }

    return results;
}

/**
 * Attempt to hold a single hotel at the current price (R17 — hold-on-select).
 *
 * Called when the customer selects a hotel that was not held at offer-send time.
 * Returns HoldResult plus the groupId and calculated option end so the caller
 * can link the new group back to the proposalHotel row.
 */
export async function holdSingleHotelForSelection(params: {
    hotel: {
        id: string;
        hotelCode: string;
        hotelName: string | null;
        freeCancellation: boolean | null;
        totalPrice: unknown;
        currency: string | null;
    };
    request: {
        id: string;
        referenceNumber: number | null;
        externalRequestId: string | null;
        checkinDate: Date;
        nights: number;
        currencyCode: string | null;
        rooms: unknown;
    };
    proposalId: string;
    sentById?: string;
}): Promise<HoldResult & { groupId: string | null; optionEnd: Date | null }> {
    const { hotel, request, proposalId, sentById } = params;

    const occupancies = roomsFromBreakdown((request.rooms as any) ?? {});
    const totalRooms = occupancies.length;

    if (totalRooms === 0) {
        return { hotelCode: hotel.hotelCode, hotelName: hotel.hotelName, success: false, groupReference: null, groupId: null, optionEnd: null, reason: 'No rooms on the request' };
    }

    if (hotel.freeCancellation === false) {
        return { hotelCode: hotel.hotelCode, hotelName: hotel.hotelName, success: false, groupReference: null, groupId: null, optionEnd: null, reason: 'Non-refundable rate — cannot hold (R4)' };
    }

    const manifest = buildPassengerManifest(occupancies);

    try {
        const group = await groupBookingService.bookGroup({
            requestId: request.id,
            proposalId,
            hotelCode: hotel.hotelCode,
            hotelName: hotel.hotelName ?? undefined,
            checkInDate: request.checkinDate,
            nights: request.nights,
            roomsRequested: totalRooms,
            quotedTotal: hotel.totalPrice ? Number(hotel.totalPrice) : undefined,
            currency: hotel.currency ?? request.currencyCode ?? 'EUR',
            rooms: manifest,
            createdById: sentById,
        });

        const deadlines = group.bookings
            .map((b) => b.cancellationDeadline)
            .filter((d): d is Date => d !== null);
        const earliestDeadline = deadlines.length > 0
            ? new Date(Math.min(...deadlines.map((d) => d.getTime())))
            : null;

        const optionEnd = calculateOptionEnd(new Date(), earliestDeadline);
        const success = group.roomsConfirmed > 0;

        await prisma.bookingGroup.update({
            where: { id: group.id },
            data: {
                holdType: 'option_hold',
                // Already selected — go straight to 'selected' status on success
                status: success ? 'selected' : 'failed',
                optionEndsAt: success ? optionEnd : undefined,
                supplierDeadline: earliestDeadline,
                externalRequestId: request.externalRequestId,
            },
        });

        return {
            hotelCode: hotel.hotelCode,
            hotelName: hotel.hotelName,
            success,
            groupReference: group.groupReference,
            groupId: group.id,
            optionEnd: success ? optionEnd : null,
            reason: success ? undefined : (group.shortfallNote ?? 'No rooms confirmed'),
        };
    } catch (err: any) {
        const isPriceDrift = err instanceof GroupBookingError && err.code === 'PRICE_DRIFT_EXCEEDED';
        return {
            hotelCode: hotel.hotelCode,
            hotelName: hotel.hotelName,
            success: false,
            groupReference: null,
            groupId: null,
            optionEnd: null,
            reason: isPriceDrift
                ? `Price increased above offer — R17 hold blocked (R16). ${err.message}`
                : (err.message ?? 'Unknown error'),
        };
    }
}

export default { holdHotelsOnSend, calculateOptionEnd, holdSingleHotelForSelection };
