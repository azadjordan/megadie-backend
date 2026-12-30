import express from 'express';
import { protect, admin } from '../middleware/authMiddleware.js';
import { requireTrustedOrigin } from '../config/trustedOrigins.js';
import { listCouriers, saveCourier } from '../controllers/courierController.js';

const router = express.Router();
router.use(protect, admin, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.route('/').get(listCouriers).post(requireTrustedOrigin, saveCourier);
router.patch('/:id', requireTrustedOrigin, saveCourier);
export default router;
