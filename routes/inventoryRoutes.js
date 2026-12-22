import express from "express";
import {
  getInventoryProducts,
  getInventoryAllocations,
  getInventoryMovements,
} from "../controllers/inventoryController.js";
import { protect, admin } from "../middleware/authMiddleware.js";
import { adminList } from '../controllers/makeSpaceController.js';
import { adminOverview, adminHistory } from '../controllers/slotInspectionController.js';

const router = express.Router();

// /api/inventory/products
router.get("/products", protect, admin, getInventoryProducts);
router.get("/allocations", protect, admin, getInventoryAllocations);
router.get("/movements", protect, admin, getInventoryMovements);
router.get('/make-space', protect, admin, adminList);
router.get('/check-slots', protect, admin, adminOverview);
router.get('/check-slots/:id', protect, admin, adminHistory);

export default router;
