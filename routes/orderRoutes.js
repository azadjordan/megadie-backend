import { readFulfillment, saveFulfillment } from '../utils/fulfillment.js';
import { ReservationError } from '../utils/slotWriteGuard.js';
import mongoose from 'mongoose';
import { saveCourierPickup } from '../controllers/courierPickupController.js';
import { readOrderMovement, saveOrderMovement, deliverOrder } from "../controllers/orderMovementController.js";
// routes/orderRoutes.js
import express from "express";
import {
  getOrders,
  getOrdersWorkSummary,
  createOrderFromQuote,
  getMyOrders,
  getOrderById,
  getOrderDeletePreview,
  deleteOrder,
  updateOrder,
  cancelOrderAndCleanup,
} from "../controllers/orderController.js";
import {
  getOrderAllocations,
  upsertOrderAllocation,
  deleteOrderAllocation,
  finalizeOrderAllocations,
  reserveAllOrderAllocations,
} from "../controllers/orderAllocationController.js";
import { protect, admin, requireApproved } from "../middleware/authMiddleware.js";
import { getOrderFulfillmentSheet, updateOrderDelivery } from "../controllers/orderDeliveryController.js";
import { readOrderItemsEditor, previewOrderItemChanges, applyOrderItemChanges, findOrderItemProducts } from "../controllers/orderItemController.js";
import { requireTrustedOrigin } from "../config/trustedOrigins.js";
import * as stockReturn from '../controllers/stockReturnController.js';

const router = express.Router();

// ✅ Get all orders (admin)
router.get("/", protect, admin, getOrders);
router.get("/work-summary", protect, admin, getOrdersWorkSummary);
// ✅ Get my orders (user)
router.get("/my", protect, requireApproved, getMyOrders);

// ✅ Create order from quote (admin)
router.post("/from-quote/:quoteId", protect, admin, createOrderFromQuote);

// Mark order as delivered (admin)
router.put("/:id/deliver", protect, admin, deliverOrder);
router.get("/:id/movement", protect, admin, readOrderMovement);
router.post("/:id/movement", protect, admin, requireTrustedOrigin, saveOrderMovement);
// Cancel order and cleanup (admin)
router.post("/:id/cancel", protect, admin, cancelOrderAndCleanup);
// Preview order delete cleanup (admin)
router.get("/:id/delete-preview", protect, admin, getOrderDeletePreview);
router.get('/:id/stock-return', protect, admin, stockReturn.preview);
router.post('/:id/stock-return', protect, admin, requireTrustedOrigin, stockReturn.start);
router.get("/:id/items-editor", protect, admin, readOrderItemsEditor);
router.get("/:id/item-products", protect, admin, findOrderItemProducts);
router.post("/:id/items-preview", protect, admin, requireTrustedOrigin, previewOrderItemChanges);
router.put("/:id/items", protect, admin, requireTrustedOrigin, applyOrderItemChanges);
router.get("/:id/fulfillment-sheet", protect, admin, getOrderFulfillmentSheet);
router.put("/:id/delivery-details", protect, admin, updateOrderDelivery);
router.put('/:id/courier-pickup', protect, admin, requireTrustedOrigin, saveCourierPickup);

const fulfillment = operation => async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid order.' });
  try {
    res.json({ data: await operation(req.params.id, req.user, req.body || {}) });
  } catch (error) {
    if (error instanceof ReservationError) return res.status(error.statusCode).json({ message: error.message });
    next(error);
  }
};
router.get('/:id/fulfillment', protect, admin, fulfillment(readFulfillment));
router.put('/:id/fulfillment', protect, admin, requireTrustedOrigin, fulfillment(saveFulfillment));

// Order allocations (admin)
router.get("/:id/allocations", protect, admin, getOrderAllocations);
router.post("/:id/allocations", protect, admin, upsertOrderAllocation);
router.post("/:id/allocations/reserve-all", protect, admin, reserveAllOrderAllocations);
router.post("/:id/allocations/finalize", protect, admin, finalizeOrderAllocations);
router.delete("/:id/allocations/:allocationId", protect, admin, deleteOrderAllocation);

// ✅ Get / Update / Delete order by ID
router
  .route("/:id")
  .get(protect, requireApproved, getOrderById)
  .put(protect, admin, updateOrder)
  .delete(protect, admin, deleteOrder);

export default router;
