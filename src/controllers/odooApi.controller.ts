import { Request, Response } from 'express';
import odooApiService, { OdooApiError } from '../services/odooApi.service';
import logger from '../utils/logger';

function handleError(err: unknown, res: Response) {
    if (err instanceof OdooApiError) {
        return res.status(err.statusCode).json({
            error: { code: err.code, message: err.message },
            ...(err.details ? { details: err.details } : {}),
        });
    }
    logger.error({ err }, 'Unhandled error in Odoo API controller');
    return res.status(500).json({
        error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
    });
}

type GroupRefParams = { groupRef: string };

async function getGroupStatus(req: Request<GroupRefParams>, res: Response) {
    try {
        const result = await odooApiService.getGroupStatus(req.params.groupRef);
        return res.json(result);
    } catch (err) {
        return handleError(err, res);
    }
}

async function confirmGroup(req: Request<GroupRefParams>, res: Response) {
    try {
        const result = await odooApiService.confirmGroup(req.params.groupRef, {
            odooOrderId: req.body.odooOrderId,
            odooOrderName: req.body.odooOrderName,
        });
        return res.json(result);
    } catch (err) {
        return handleError(err, res);
    }
}

async function releaseGroup(req: Request<GroupRefParams>, res: Response) {
    try {
        const result = await odooApiService.releaseGroup(req.params.groupRef, {
            reason: req.body.reason,
        });
        return res.json(result);
    } catch (err) {
        return handleError(err, res);
    }
}

async function cancelGroup(req: Request<GroupRefParams>, res: Response) {
    try {
        const result = await odooApiService.cancelGroup(req.params.groupRef, {
            reason: req.body.reason,
        });
        return res.json(result);
    } catch (err) {
        return handleError(err, res);
    }
}

async function bookNonRefundable(req: Request<GroupRefParams>, res: Response) {
    try {
        const result = await odooApiService.bookNonRefundable(req.params.groupRef, {
            approvedBy: req.body.approvedBy,
            odooOrderId: req.body.odooOrderId,
            odooOrderName: req.body.odooOrderName,
        });
        return res.json(result);
    } catch (err) {
        return handleError(err, res);
    }
}

async function createRequest(req: Request, res: Response) {
    try {
        const result = await odooApiService.createRequest({
            salesOfferId: req.body.salesOfferId,
            salesOfferNumber: req.body.salesOfferNumber,
            externalRequestId: req.body.externalRequestId,
            destinationName: req.body.destinationName,
            destinationId: req.body.destinationId,
            checkinDate: req.body.checkinDate,
            checkoutDate: req.body.checkoutDate,
            rooms: req.body.rooms,
            contactName: req.body.contactName,
            contactEmail: req.body.contactEmail,
            contactPhone: req.body.contactPhone,
            companyName: req.body.companyName,
            currencyCode: req.body.currencyCode,
            starRatings: req.body.starRatings,
            budget: req.body.budget,
            specialRequirements: req.body.specialRequirements,
            nationalityCode: req.body.nationalityCode,
            odooContactId: req.body.odooContactId,
        });
        return res.status(201).json(result);
    } catch (err) {
        return handleError(err, res);
    }
}

export default {
    getGroupStatus,
    confirmGroup,
    releaseGroup,
    cancelGroup,
    bookNonRefundable,
    createRequest,
};
