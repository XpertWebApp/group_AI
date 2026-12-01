import { Request, Response, NextFunction } from 'express';
import proposalsService from '../services/proposals.service';
import { sendResponse } from '../utils/response';

/**
 * Pull the viewer's IANA timezone from the request so PDF generation can
 * render the free-cancellation deadline in the same zone the frontend used
 * for the on-screen Offer Preview. Checked in order: `?timezone=` query,
 * `timezone` body field, then the `x-timezone` header. Returns undefined when
 * absent — the PDF service falls back to UTC in that case.
 */
function pickTimezone(req: Request): string | undefined {
    const q = (req as any).validated?.query ?? req.query ?? {};
    const b = (req as any).validated?.body ?? req.body ?? {};
    const raw =
        (typeof q.timezone === 'string' && q.timezone) ||
        (typeof b.timezone === 'string' && b.timezone) ||
        (typeof req.headers['x-timezone'] === 'string' && req.headers['x-timezone']) ||
        '';
    const tz = String(raw).trim();
    return tz.length ? tz : undefined;
}

export class ProposalsController {
    async list(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await proposalsService.getAllProposals();
            return sendResponse(res, 200, result, 'Proposals retrieved');
        } catch (error) {
            next(error);
        }
    }

    async get(req: Request, res: Response, next: NextFunction) {
        try {
            // Optional `?language=de` query param drives the hotel
            // description language; default 'en'. The FE Hotel Card
            // enrichment block (imageUrl / description / facilities)
            // is added by the service layer.
            const rawLang = String(req.query['language'] ?? '').toLowerCase();
            const language: 'en' | 'de' = rawLang === 'de' ? 'de' : 'en';
            const result = await proposalsService.getProposalById(
                req.params['id'] as string,
                { language },
            );
            return sendResponse(res, 200, result, 'Proposal retrieved');
        } catch (error) {
            next(error);
        }
    }

    async create(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await proposalsService.createProposal(req.body);
            return sendResponse(res, 201, result, 'Proposal created successfully');
        } catch (error) {
            next(error);
        }
    }

    async updateMetadata(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            const result = await proposalsService.updateMetadata(req.params['id'] as string, body, userId);
            return sendResponse(res, 200, result, 'Proposal updated');
        } catch (error) {
            next(error);
        }
    }

    async addHotel(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            const ip = req.ip;
            const result = await proposalsService.addHotelToProposal(req.params['id'] as string, body, userId, ip);
            return sendResponse(res, 201, result, 'Hotel added to proposal');
        } catch (error) {
            next(error);
        }
    }

    async removeHotel(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = (req as any).user?.id;
            const result = await proposalsService.removeHotelFromProposal(
                req.params['id'] as string,
                req.params['hotelId'] as string,
                userId,
            );
            return sendResponse(res, 200, result, 'Hotel removed from proposal');
        } catch (error) {
            next(error);
        }
    }

    async listHotels(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await proposalsService.listHotels(req.params['id'] as string);
            return sendResponse(res, 200, result, 'Hotels retrieved');
        } catch (error) {
            next(error);
        }
    }

    /**
     * PATCH /api/v1/proposals/:id/hotels/:hotelId/cancellation
     * Set or clear a staff override on the cancellation deadline. Pass
     * `cancelDeadlineOverride: null` to clear. Application-layer guard
     * rejects overrides later than the supplier's actual deadline.
     */
    async updateHotelCancellation(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ?? req.ip;
            const result = await proposalsService.updateHotelCancellation(
                req.params['id'] as string,
                req.params['hotelId'] as string,
                { cancelDeadlineOverride: body.cancelDeadlineOverride ?? null },
                userId,
                ip,
            );
            return sendResponse(res, 200, result, 'Hotel cancellation deadline updated');
        } catch (error) {
            next(error);
        }
    }

    /**
     * PATCH /api/v1/proposals/:id/payment-deadline
     * Set or clear the customer payment deadline on a proposal. Pass
     * `paymentDeadline: null` to clear. Application-layer guard rejects
     * dates in the past or on/after the earliest hotel cancellation
     * deadline on the proposal.
     */
    async updatePaymentDeadline(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ?? req.ip;
            const result = await proposalsService.updatePaymentDeadline(
                req.params['id'] as string,
                { paymentDeadline: body.paymentDeadline ?? null },
                userId,
                ip,
            );
            return sendResponse(res, 200, result, 'Proposal payment deadline updated');
        } catch (error) {
            next(error);
        }
    }

    async adjustHotelPricing(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            const result = await proposalsService.adjustHotelPricing(
                req.params['id'] as string,
                req.params['hotelId'] as string,
                body,
                userId,
            );
            return sendResponse(res, 200, result, 'Hotel pricing updated');
        } catch (error) {
            next(error);
        }
    }

    async toggleHotelIncluded(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            const ip = req.ip;
            const proposalId = req.params['id'] as string;
            const hotelId = req.params['hotelId'] as string;

            if (body.holdOnSend !== undefined) {
                const result = await proposalsService.setHoldOnSend(proposalId, hotelId, body.holdOnSend, userId, ip);
                return sendResponse(res, 200, result, 'Hold-on-send updated');
            }

            const result = await proposalsService.toggleHotelIncluded(proposalId, hotelId, body.includedInTotal, userId, ip);
            return sendResponse(res, 200, result, 'Hotel inclusion updated');
        } catch (error) {
            next(error);
        }
    }

    async addService(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            const ip = req.ip;
            const result = await proposalsService.addServiceToProposal(req.params['id'] as string, body, userId, ip);
            return sendResponse(res, 201, result, 'Service added to proposal');
        } catch (error) {
            next(error);
        }
    }

    async updateService(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            const ip = req.ip;
            const result = await proposalsService.updateServiceInProposal(
                req.params['id'] as string,
                req.params['serviceId'] as string,
                body,
                userId,
                ip,
            );
            return sendResponse(res, 200, result, 'Service updated');
        } catch (error) {
            next(error);
        }
    }

    async removeService(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = (req as any).user?.id;
            const ip = req.ip;
            await proposalsService.removeServiceFromProposal(
                req.params['id'] as string,
                req.params['serviceId'] as string,
                userId,
                ip,
            );
            return res.status(204).send();
        } catch (error) {
            next(error);
        }
    }

    async lock(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = (req as any).user?.id;
            if (!userId) return sendResponse(res, 401, null, 'Unauthorized', 'UNAUTHORIZED');
            const ip = req.ip;
            const result = await proposalsService.lockProposal(req.params['id'] as string, userId, ip);
            return sendResponse(res, 200, result, 'Proposal locked');
        } catch (error: any) {
            if (error.code === 'PROPOSAL_LOCKED') {
                return res.status(409).json({
                    error: { code: error.code, message: error.message, owner: error.owner },
                });
            }
            next(error);
        }
    }

    async unlock(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = (req as any).user?.id;
            if (!userId) return sendResponse(res, 401, null, 'Unauthorized', 'UNAUTHORIZED');
            const result = await proposalsService.unlockProposal(req.params['id'] as string, userId);
            return sendResponse(res, 200, result, 'Proposal unlocked');
        } catch (error) {
            next(error);
        }
    }

    async saveDraft(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = (req as any).user?.id;
            const result = await proposalsService.saveDraft(req.params['id'] as string, userId);
            return sendResponse(res, 200, result, 'Proposal saved as draft');
        } catch (error) {
            next(error);
        }
    }

    async send(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const userId = (req as any).user?.id;
            if (!userId) return sendResponse(res, 401, null, 'Unauthorized', 'UNAUTHORIZED');
            const ip = req.ip;
            const result = await proposalsService.sendProposal(req.params['id'] as string, body, userId, ip);

            return sendResponse(res, 200, result, 'Proposal sent');
        } catch (error: any) {
            if (error.code === 'PROPOSAL_LOCKED') {
                return res.status(409).json({
                    error: { code: error.code, message: error.message, owner: error.owner },
                });
            }
            // Email send failures from sendProposal — these now carry a structured `failure` object
            // with a specific code (NOT_CONNECTED, GMAIL_FORBIDDEN, etc.) and a per-failure HTTP status.
            if (error.code === 'EMAIL_SEND_FAILED' && error.failure) {
                return res.status(error.status ?? 502).json({
                    success: false,
                    data: error.data,           // backward-compat: { sent, emailSent, emailError, emailErrorCode, proposal }
                    message: error.message,
                    error: 'EMAIL_SEND_FAILED',
                    failure: error.failure,     // NEW: { code, message, retryable, userActionRequired, method }
                });
            }
            if (error.code === 'NO_RECIPIENT_EMAIL' || error.code === 'PDF_GENERATION_FAILED') {
                return res.status(error.status ?? 400).json({
                    success: false,
                    data: null,
                    message: error.message,
                    error: error.code,
                });
            }
            next(error);
        }
    }

    async previewPdf(req: Request, res: Response, next: NextFunction) {
        try {
            const body = (req as any).validated?.body ?? req.body;
            const timezone = pickTimezone(req);
            const result = await proposalsService.previewPdf(req.params['id'] as string, body.language, timezone);
            if (result.pdfBuffer) {
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', 'inline; filename="offer-preview.pdf"');
                return res.send(result.pdfBuffer);
            }
            return sendResponse(res, 200, { previewUrl: null }, 'PDF preview not available');
        } catch (error) {
            next(error);
        }
    }

    async downloadPdf(req: Request, res: Response, next: NextFunction) {
        try {
            const query = (req as any).validated?.query ?? req.query;
            const language = query.language as 'en' | 'de' | undefined;
            const { pdfBuffer, filename } = await proposalsService.downloadPdf(
                req.params['id'] as string,
                language,
                pickTimezone(req),
            );
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
            return res.send(pdfBuffer);
        } catch (error) {
            next(error);
        }
    }

    /** GET /:id/offers — list offer history for a proposal */
    async listOffers(req: Request, res: Response, next: NextFunction) {
        try {
            const offers = await proposalsService.listOffers(req.params['id'] as string);
            return sendResponse(res, 200, { offers, count: offers.length }, 'Offer history retrieved');
        } catch (error) {
            next(error);
        }
    }

    /** GET /:id/offers/:offerId/pdf — download the PDF for a specific offer */
    async downloadOfferPdf(req: Request, res: Response, next: NextFunction) {
        try {
            const proposalId = req.params['id'] as string;
            const offerId = req.params['offerId'] as string;
            const query = (req as any).validated?.query ?? req.query;
            const language = query.language as 'en' | 'de' | undefined;
            const { pdfBuffer, filename } = await proposalsService.downloadOfferPdf(
                proposalId,
                offerId,
                language,
                pickTimezone(req),
            );
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
            return res.send(pdfBuffer);
        } catch (error) {
            next(error);
        }
    }

    async approve(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = (req as any).user?.id;
            if (!userId) return sendResponse(res, 401, null, 'Unauthorized', 'UNAUTHORIZED');
            const body = (req as any).validated?.body ?? req.body;
            const ip = req.ip;
            const result = await proposalsService.approveProposal(
                req.params['id'] as string,
                { agentEmail: body.agentEmail, adminNotes: body.adminNotes, language: body.language },
                userId,
                ip,
            );
            return sendResponse(res, 200, result, 'Proposal approved');
        } catch (error: any) {
            if (error.code === 'PROPOSAL_NOT_APPROVABLE') {
                return res.status(409).json({ error: { code: error.code, message: error.message } });
            }
            next(error);
        }
    }

    async decline(req: Request, res: Response, next: NextFunction) {
        try {
            const userId = (req as any).user?.id;
            if (!userId) return sendResponse(res, 401, null, 'Unauthorized', 'UNAUTHORIZED');
            const body = (req as any).validated?.body ?? req.body;
            const ip = req.ip;
            const result = await proposalsService.declineProposal(
                req.params['id'] as string,
                { rejectionReason: body.rejectionReason },
                userId,
                ip,
            );
            return sendResponse(res, 200, result, 'Proposal declined');
        } catch (error: any) {
            if (
                error.code === 'PROPOSAL_NOT_APPROVABLE' ||
                error.code === 'PROPOSAL_NOT_DECLINABLE' ||
                error.code === 'REJECTION_REASON_REQUIRED'
            ) {
                return res.status(error.status ?? 409).json({ error: { code: error.code, message: error.message } });
            }
            next(error);
        }
    }
}

export default new ProposalsController();
