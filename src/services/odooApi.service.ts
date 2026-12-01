import { PrismaClient, BookingGroupStatus } from '@prisma/client';
import groupBookingService from './groupBooking.service';
import wbeBookingService from './wbeBooking.service';
import { sendWebhook } from './odooWebhook.service';
import logger from '../utils/logger';

const prisma = new PrismaClient();

export class OdooApiError extends Error {
    constructor(
        message: string,
        readonly code: string,
        readonly statusCode: number = 409,
        readonly details?: unknown,
    ) {
        super(message);
        this.name = 'OdooApiError';
    }
}

export interface GroupStatusDto {
    groupRef: string;
    status: string;
    hotelCode: string;
    hotelName: string | null;
    checkInDate: string;
    checkOutDate: string;
    nights: number;
    roomsRequested: number;
    roomsConfirmed: number;
    quotedTotal: number | null;
    confirmedTotal: number | null;
    currency: string | null;
    nonRefundable: boolean;
    optionPeriod: {
        startsAt: string | null;
        endsAt: string | null;
        supplierDeadline: string | null;
        expired: boolean;
    } | null;
    subBookings: {
        bookingReference: string | null;
        agencyReference: string;
        supplierCode: string | null;
        status: string;
        roomsInSlice: number | null;
        totalPrice: number | null;
        currency: string | null;
        cancellationDeadline: string | null;
        nonRefundable: boolean | null;
    }[];
}

function toGroupDto(group: any): GroupStatusDto {
    const bookings = group.bookings ?? [];
    return {
        groupRef: group.groupReference,
        status: group.status,
        hotelCode: group.hotelCode,
        hotelName: group.hotelName,
        checkInDate: group.checkInDate.toISOString().split('T')[0],
        checkOutDate: group.checkOutDate.toISOString().split('T')[0],
        nights: group.nights,
        roomsRequested: group.roomsRequested,
        roomsConfirmed: group.roomsConfirmed,
        quotedTotal: group.quotedTotal ? Number(group.quotedTotal) : null,
        confirmedTotal: group.totalBooked ? Number(group.totalBooked) : null,
        currency: group.currency,
        nonRefundable: bookings.some((b: any) => b.nonRefundable === true),
        optionPeriod: group.holdType === 'option_hold' ? {
            startsAt: group.createdAt?.toISOString() ?? null,
            endsAt: group.optionEndsAt?.toISOString() ?? null,
            supplierDeadline: group.supplierDeadline?.toISOString() ?? null,
            expired: group.optionEndsAt ? new Date() > group.optionEndsAt : false,
        } : null,
        subBookings: bookings.map((b: any) => ({
            bookingReference: b.bookingReference,
            agencyReference: b.agencyReference,
            supplierCode: b.supplierCode,
            status: b.status,
            roomsInSlice: b.roomsInSlice,
            totalPrice: b.totalPrice ? Number(b.totalPrice) : null,
            currency: b.currency,
            cancellationDeadline: b.cancellationDeadline?.toISOString() ?? null,
            nonRefundable: b.nonRefundable,
        })),
    };
}

async function findGroupOrThrow(groupRef: string) {
    const group = await prisma.bookingGroup.findUnique({
        where: { groupReference: groupRef },
        include: { bookings: true, request: true },
    });
    if (!group) {
        throw new OdooApiError(`Group ${groupRef} not found`, 'NOT_FOUND', 404);
    }
    return group;
}

/**
 * GET /odoo-api/groups/:groupRef/status
 */
async function getGroupStatus(groupRef: string): Promise<GroupStatusDto> {
    const group = await findGroupOrThrow(groupRef);
    return toGroupDto(group);
}

/**
 * POST /odoo-api/groups/:groupRef/confirm
 *
 * Odoo sends this when "released for booking" — customer signed, payment
 * received. We confirm all sub-bookings by issuing vouchers (P3).
 */
async function confirmGroup(
    groupRef: string,
    params: { odooOrderId: number; odooOrderName?: string },
): Promise<GroupStatusDto> {
    const group = await findGroupOrThrow(groupRef);

    const confirmable: BookingGroupStatus[] = ['held', 'selected'];
    if (!confirmable.includes(group.status)) {
        if (group.status === 'confirmed') {
            throw new OdooApiError('Group already confirmed', 'ALREADY_CONFIRMED');
        }
        if (group.status === 'cancelled' || group.status === 'released') {
            throw new OdooApiError('Group is cancelled/released', 'ALREADY_CANCELLED');
        }
        if (group.optionEndsAt && new Date() > group.optionEndsAt) {
            throw new OdooApiError('Option period has expired', 'OPTION_EXPIRED');
        }
        throw new OdooApiError(`Group in status ${group.status} cannot be confirmed`, 'INVALID_STATE');
    }

    await prisma.bookingGroup.update({
        where: { id: group.id },
        data: {
            odooOrderId: params.odooOrderId,
            odooOrderName: params.odooOrderName,
        },
    });

    const activeBookings = group.bookings.filter(
        (b) => b.status === 'booked' || b.status === 'prebooked',
    );

    let voucherErrors = 0;
    for (const booking of activeBookings) {
        try {
            await wbeBookingService.issueVoucher(booking.id);
        } catch (err: any) {
            voucherErrors++;
            logger.error({ err, bookingId: booking.id, groupRef },
                'Failed to issue voucher for sub-booking');
        }
    }

    const newStatus: BookingGroupStatus = voucherErrors === 0 ? 'confirmed' : 'partial';
    await prisma.bookingGroup.update({
        where: { id: group.id },
        data: {
            status: newStatus,
            completedAt: new Date(),
        },
    });

    const updated = await prisma.bookingGroup.findUniqueOrThrow({
        where: { id: group.id },
        include: { bookings: true },
    });

    sendWebhook({
        event: 'booking.confirmed',
        timestamp: new Date().toISOString(),
        groupRef: updated.groupReference,
        requestRef: (updated as any).request?.referenceNumber ?? undefined,
        salesOfferId: (updated as any).request?.odooSalesOfferId ?? null,
        salesOfferNumber: (updated as any).request?.odooSalesOfferNumber ?? null,
        externalRequestId: updated.externalRequestId,
        hotelCode: updated.hotelCode,
        hotelName: updated.hotelName,
        roomsConfirmed: updated.roomsConfirmed,
        confirmedTotal: updated.totalBooked ? Number(updated.totalBooked) : null,
        currency: updated.currency,
    }).catch((err) => logger.error({ err }, 'Failed to send booking.confirmed webhook'));

    return toGroupDto(updated);
}

/**
 * POST /odoo-api/groups/:groupRef/release
 *
 * Release all held options for this group (P4).
 */
async function releaseGroup(
    groupRef: string,
    params: { reason?: string },
): Promise<GroupStatusDto> {
    const group = await findGroupOrThrow(groupRef);

    if (group.status === 'released' || group.status === 'cancelled') {
        throw new OdooApiError('Group already released/cancelled', 'ALREADY_CANCELLED');
    }
    if (group.status === 'confirmed') {
        throw new OdooApiError('Cannot release a confirmed group — use cancel instead', 'ALREADY_CONFIRMED');
    }

    const holdable = group.bookings.filter(
        (b) => b.status === 'booked' || b.status === 'prebooked',
    );

    for (const booking of holdable) {
        try {
            await wbeBookingService.cancel(booking.id);
        } catch (err: any) {
            logger.error({ err, bookingId: booking.id, groupRef },
                'Failed to cancel sub-booking during release');
        }
    }

    await prisma.bookingGroup.update({
        where: { id: group.id },
        data: {
            status: 'released',
            releasedAt: new Date(),
        },
    });

    const updated = await prisma.bookingGroup.findUniqueOrThrow({
        where: { id: group.id },
        include: { bookings: true },
    });

    sendWebhook({
        event: 'option.released',
        timestamp: new Date().toISOString(),
        groupRef: updated.groupReference,
        requestRef: (updated as any).request?.referenceNumber ?? undefined,
        salesOfferId: (updated as any).request?.odooSalesOfferId ?? null,
        salesOfferNumber: (updated as any).request?.odooSalesOfferNumber ?? null,
        externalRequestId: updated.externalRequestId,
        reason: params.reason ?? 'odoo_request',
    }).catch((err) => logger.error({ err }, 'Failed to send option.released webhook'));

    return toGroupDto(updated);
}

/**
 * POST /odoo-api/groups/:groupRef/cancel
 *
 * Cancel all sub-bookings for this group (P6).
 */
async function cancelGroup(
    groupRef: string,
    params: { reason: string },
): Promise<GroupStatusDto & { cancellationCharges: any[] }> {
    const group = await findGroupOrThrow(groupRef);

    if (group.status === 'cancelled') {
        throw new OdooApiError('Group already cancelled', 'ALREADY_CANCELLED');
    }

    const cancellable = group.bookings.filter(
        (b) => ['booked', 'prebooked', 'vouchered'].includes(b.status),
    );

    const charges: { bookingReference: string | null; charge: number; currency: string }[] = [];

    for (const booking of cancellable) {
        try {
            await wbeBookingService.cancel(booking.id);
            const refreshed = await prisma.booking.findUnique({ where: { id: booking.id } });
            if (refreshed?.cancellationCharge && Number(refreshed.cancellationCharge) > 0) {
                charges.push({
                    bookingReference: refreshed.bookingReference,
                    charge: Number(refreshed.cancellationCharge),
                    currency: refreshed.currency ?? 'EUR',
                });
            }
        } catch (err: any) {
            logger.error({ err, bookingId: booking.id, groupRef },
                'Failed to cancel sub-booking');
        }
    }

    await prisma.bookingGroup.update({
        where: { id: group.id },
        data: {
            status: 'cancelled',
            cancelledAt: new Date(),
        },
    });

    const updated = await prisma.bookingGroup.findUniqueOrThrow({
        where: { id: group.id },
        include: { bookings: true },
    });

    const totalCharge = charges.reduce((sum, c) => sum + c.charge, 0);

    sendWebhook({
        event: 'booking.cancelled',
        timestamp: new Date().toISOString(),
        groupRef: updated.groupReference,
        requestRef: (updated as any).request?.referenceNumber ?? undefined,
        salesOfferId: (updated as any).request?.odooSalesOfferId ?? null,
        salesOfferNumber: (updated as any).request?.odooSalesOfferNumber ?? null,
        externalRequestId: updated.externalRequestId,
        reason: params.reason,
        cancellationCharges: charges,
        totalCharge,
        currency: updated.currency ?? 'EUR',
    }).catch((err) => logger.error({ err }, 'Failed to send booking.cancelled webhook'));

    return { ...toGroupDto(updated), cancellationCharges: charges };
}

/**
 * POST /odoo-api/groups/:groupRef/book-nonrefundable
 *
 * Book a non-refundable rate after customer signature + approval (P5).
 * Re-checks price. Higher price → stops with PRICE_INCREASED.
 * Lower or equal → books and sends the confirmed price back.
 */
async function bookNonRefundable(
    groupRef: string,
    params: { approvedBy: string; odooOrderId: number; odooOrderName?: string },
): Promise<GroupStatusDto> {
    const group = await findGroupOrThrow(groupRef);

    if (group.status === 'confirmed') {
        throw new OdooApiError('Group already confirmed', 'ALREADY_BOOKED');
    }

    // TODO: Implement non-refundable booking flow
    // 1. Re-search WBE for current price
    // 2. Compare against quoted price
    // 3. If higher → throw PRICE_INCREASED with both prices
    // 4. If lower/equal → book via groupBookingService
    // 5. Send booking.confirmed webhook with new price

    throw new OdooApiError(
        'Non-refundable booking flow not yet implemented',
        'NOT_IMPLEMENTED',
        501,
    );
}

/**
 * POST /odoo-api/requests
 *
 * Odoo sends a new group booking request to GroupHub (spec createRequest).
 * We store salesOfferId + salesOfferNumber for echoing on all subsequent events.
 */
async function createRequest(params: {
    salesOfferId: number;
    salesOfferNumber: string;
    externalRequestId?: string;
    destinationName: string;
    destinationId?: number;
    checkinDate: string;
    checkoutDate: string;
    rooms: Record<string, { qty: number }>;
    contactName: string;
    contactEmail: string;
    contactPhone?: string;
    companyName?: string;
    currencyCode?: string;
    starRatings?: number[];
    budget?: number;
    specialRequirements?: string;
    nationalityCode?: string;
    odooContactId?: number;
}): Promise<{ requestId: string; referenceNumber: number; status: string }> {
    const {
        salesOfferId, salesOfferNumber, externalRequestId,
        destinationName, destinationId, checkinDate, checkoutDate,
        rooms, contactName, contactEmail, contactPhone, companyName,
        currencyCode, starRatings, budget, specialRequirements,
        nationalityCode, odooContactId,
    } = params;

    const checkIn = new Date(checkinDate);
    const checkOut = new Date(checkoutDate);
    const nights = Math.round((checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24));

    const request = await prisma.bookingRequest.create({
        data: {
            status: 'pending',
            destinationName,
            destinationId: destinationId ?? null,
            checkinDate: checkIn,
            checkoutDate: checkOut,
            nights,
            rooms,
            contactName,
            contactEmail,
            contactPhone: contactPhone ?? null,
            companyName: companyName ?? null,
            currencyCode: currencyCode ?? 'EUR',
            nationalityCode: nationalityCode ?? null,
            specialRequirements: specialRequirements ?? null,
            externalRequestId: externalRequestId ?? null,
            odooContactId: odooContactId ?? null,
            odooSalesOfferId: salesOfferId,
            odooSalesOfferNumber: salesOfferNumber,
        } as any,
    });

    return {
        requestId: request.id,
        referenceNumber: request.referenceNumber ?? 0,
        status: request.status,
    };
}

export default {
    getGroupStatus,
    confirmGroup,
    releaseGroup,
    cancelGroup,
    bookNonRefundable,
    createRequest,
};
