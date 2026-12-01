import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import odooApiController from '../controllers/odooApi.controller';
import { verifyOdooApiSignature, idempotencyGuard } from '../middlewares/odooApiAuth.middleware';

const router = Router();

const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests, try again later' } },
});

router.use(apiLimiter);
router.use(verifyOdooApiSignature);

router.post(
    '/requests',
    idempotencyGuard,
    odooApiController.createRequest,
);

router.get(
    '/groups/:groupRef/status',
    odooApiController.getGroupStatus,
);

router.post(
    '/groups/:groupRef/confirm',
    idempotencyGuard,
    odooApiController.confirmGroup,
);

router.post(
    '/groups/:groupRef/release',
    idempotencyGuard,
    odooApiController.releaseGroup,
);

router.post(
    '/groups/:groupRef/cancel',
    idempotencyGuard,
    odooApiController.cancelGroup,
);

router.post(
    '/groups/:groupRef/book-nonrefundable',
    idempotencyGuard,
    odooApiController.bookNonRefundable,
);

export default router;
