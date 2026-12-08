import asyncHandler from "../middleware/asyncHandler.js";
import mongoose from "mongoose";
import SlotItem from "../models/slotItemModel.js";
import Slot from "../models/slotModel.js";
import OrderAllocation from "../models/orderAllocationModel.js";
import { applySlotOccupancyDelta } from "../utils/slotOccupancy.js";
import { logInventoryMovement, getUnitCbm } from "../utils/inventoryMovement.js";

const hasReservedAllocations = async (slotId, productIds, session = null) => {
  if (!productIds || productIds.length === 0) return false;
  const query = OrderAllocation.exists({
    slot: slotId,
    product: { $in: productIds },
    $or: [{ status: "Reserved" }, { status: { $exists: false } }],
  });
  if (session) {
    query.session(session);
  }
  const exists = await query;
  return Boolean(exists);
};

const getReservedProductIds = async (slotId, productIds, session = null) => {
  if (!productIds || productIds.length === 0) return new Set();
  const query = OrderAllocation.find({
    slot: slotId,
    product: { $in: productIds },
    $or: [{ status: "Reserved" }, { status: { $exists: false } }],
  })
    .select("product")
    .lean();
  if (session) {
    query.session(session);
  }

  const rows = await query;
  return new Set(rows.map((row) => String(row.product)));
};

const normalizeBulkAdjustItems = (items, res) => {
  if (!Array.isArray(items) || items.length === 0) {
    res.status(400);
    throw new Error("Provide at least one item to adjust.");
  }

  if (items.length > 100) {
    res.status(400);
    throw new Error("Adjust up to 100 SKU(s) at a time.");
  }

  const seenProductIds = new Set();
  return items.map((entry) => {
    const productId = String(entry?.productId || entry?.product || "").trim();
    const deltaValue = Number(entry?.deltaQty);

    if (!mongoose.isValidObjectId(productId)) {
      res.status(400);
      throw new Error("One or more product ids are invalid.");
    }

    if (
      !Number.isFinite(deltaValue) ||
      !Number.isInteger(deltaValue) ||
      deltaValue <= 0
    ) {
      res.status(400);
      throw new Error("deltaQty must be a positive integer for every item.");
    }

    if (seenProductIds.has(productId)) {
      res.status(400);
      throw new Error("Duplicate product ids are not allowed.");
    }
    seenProductIds.add(productId);

    return { productId, deltaQty: deltaValue };
  });
};

const getReservedQty = async (slotId, productId, session = null) => {
  const query = OrderAllocation.find({
    slot: slotId,
    product: productId,
    $or: [{ status: "Reserved" }, { status: { $exists: false } }],
  })
    .select("qty")
    .lean();
  if (session) {
    query.session(session);
  }

  const rows = await query;
  return rows.reduce((sum, row) => sum + (Number(row.qty) || 0), 0);
};

/* =========================
   GET /api/slot-items/by-product/:productId
   Lists all slot items for a product (for picking UI)
   ========================= */
export const getSlotItemsByProduct = asyncHandler(async (req, res) => {
  const { productId } = req.params;
  const { orderId } = req.query;

  if (!mongoose.isValidObjectId(productId)) {
    res.status(400);
    throw new Error("Invalid product id.");
  }
  if (orderId && !mongoose.isValidObjectId(orderId)) {
    res.status(400);
    throw new Error("Invalid order id.");
  }

  let items = await SlotItem.find({ product: productId })
    .populate("slot", "label store unit position")
    .sort({ qty: 1, createdAt: -1, _id: 1 })
    .lean();

  const slotIds = items
    .map((item) => item.slot?._id || item.slot)
    .filter(Boolean);
  if (slotIds.length) {
    const reservedFilter = {
      product: productId,
      slot: { $in: slotIds },
      $or: [{ status: "Reserved" }, { status: { $exists: false } }],
    };
    if (orderId) {
      reservedFilter.order = { $ne: orderId };
    }

    const reservedRows = await OrderAllocation.find(reservedFilter)
      .select("slot qty pickedQty")
      .lean();

    const reservedBySlot = new Map();
    for (const row of reservedRows) {
      const slotKey = String(row.slot);
      const qtyValue = Number(row.qty) || 0;
      reservedBySlot.set(slotKey, (reservedBySlot.get(slotKey) || 0) + qtyValue);
    }

    const pendingRows = await OrderAllocation.find({ product: productId, slot: { $in: slotIds }, pickedQty: { $gt: 0 }, $or: [{ status: "Reserved" }, { status: { $exists: false } }] }).select("slot pickedQty").lean();
    const pending = new Map();
    for (const row of pendingRows) pending.set(String(row.slot), (pending.get(String(row.slot)) || 0) + row.pickedQty);
    items = items.map((item) => {
      const slotKey = String(item.slot?._id || item.slot);
      const reservedQty = reservedBySlot.get(slotKey) || 0;
      const onHand = Number(item.qty) || 0;
      const availableQty = Math.max(0, onHand - reservedQty);
      return { ...item, reservedQty, availableQty, pendingPickedQty: pending.get(slotKey) || 0 };
    });
  }

  res.status(200).json({
    success: true,
    message: "Slot items retrieved successfully.",
    data: items,
  });
});

/* =========================
   GET /api/slot-items/by-slot/:slotId
   Lists all slot items for a slot
   ========================= */
export const getSlotItemsBySlot = asyncHandler(async (req, res) => {
  const { slotId } = req.params;

  if (!mongoose.isValidObjectId(slotId)) {
    res.status(400);
    throw new Error("Invalid slot id.");
  }

  const items = await SlotItem.find({ slot: slotId })
    .populate("product", "name sku catalogCode")
    .sort({ qty: -1, updatedAt: -1 })
    .lean();
  const productIds = items
    .map((item) => item.product?._id || item.product)
    .filter(Boolean);

  let rows = items;
  if (productIds.length) {
    const reservedRows = await OrderAllocation.find({
      slot: slotId,
      product: { $in: productIds },
      $or: [{ status: "Reserved" }, { status: { $exists: false } }],
    })
      .select("product qty pickedQty")
      .lean();

    const reservedByProduct = new Map();
    for (const row of reservedRows) {
      const productKey = String(row.product);
      const qtyValue = Number(row.qty) || 0;
      reservedByProduct.set(
        productKey,
        (reservedByProduct.get(productKey) || 0) + qtyValue
      );
    }

    const pendingByProduct = new Map();
    for (const row of reservedRows) pendingByProduct.set(String(row.product), (pendingByProduct.get(String(row.product)) || 0) + (row.pickedQty || 0));
    rows = items.map((item) => {
      const productKey = String(item.product?._id || item.product);
      const reservedQty = reservedByProduct.get(productKey) || 0;
      const onHand = Number(item.qty) || 0;
      return {
        ...item,
        reservedQty,
        availableQty: Math.max(0, onHand - reservedQty),
        pendingPickedQty: pendingByProduct.get(productKey) || 0,
      };
    });
  }

  res.status(200).json({
    success: true,
    message: "Slot items retrieved successfully.",
    data: rows,
  });
});

/* =========================
   POST /api/slot-items/adjust
   Adds stock for a product in a slot
   Body: { productId, slotId, deltaQty }
   ========================= */
export const adjustSlotItem = asyncHandler(async (req, res) => {
  const { productId, slotId, deltaQty } = req.body || {};

  if (!mongoose.isValidObjectId(productId)) {
    res.status(400);
    throw new Error("Invalid product id.");
  }

  if (!mongoose.isValidObjectId(slotId)) {
    res.status(400);
    throw new Error("Invalid slot id.");
  }

  const deltaValue = Number(deltaQty);
  if (
    !Number.isFinite(deltaValue) ||
    !Number.isInteger(deltaValue) ||
    deltaValue <= 0
  ) {
    res.status(400);
    throw new Error("deltaQty must be a positive integer.");
  }

  const session = await mongoose.startSession();
  let responseData = null;
  let responseStatus = 200;

  try {
    await session.withTransaction(async () => {
      const slot = await Slot.findById(slotId)
        .select("_id label cbm")
        .session(session);
      if (!slot) {
        res.status(404);
        throw new Error("Slot not found.");
      }

      const reservedExists = await hasReservedAllocations(
        slotId,
        [productId],
        session
      );
      if (reservedExists) {
        res.status(409);
        throw new Error(
          "Stock adjustments are blocked while allocations are unresolved for this slot."
        );
      }

      let item = await SlotItem.findOne({
        product: productId,
        slot: slotId,
      }).session(session);
      const prevCbm = item ? Number(item.cbm || 0) : 0;

      if (!item) {
        item = new SlotItem({
          product: productId,
          slot: slotId,
          qty: deltaValue,
        });
      } else {
        item.qty = Number(item.qty || 0) + deltaValue;
      }

      const wasNew = item.isNew;
      const saved = await item.save({ session });
      const nextCbm = Number(saved.cbm || 0);
      const deltaCbm = nextCbm - prevCbm;
      if (deltaCbm) {
        await applySlotOccupancyDelta(slotId, deltaCbm, session);
      }

      const unitCbm = getUnitCbm(deltaCbm, deltaValue);
      await logInventoryMovement(
        {
          type: "ADJUST_IN",
          product: productId,
          slot: slotId,
          qty: deltaValue,
          unitCbm: unitCbm || undefined,
          cbm: deltaCbm || undefined,
          actor: req.user?._id || null,
        },
        session
      );

      const populated = await SlotItem.findById(saved._id)
        .populate("product", "name sku")
        .populate("slot", "label store unit position")
        .session(session);

      responseData = populated || saved;
      responseStatus = wasNew ? 201 : 200;
    });
  } finally {
    session.endSession();
  }

  res.status(responseStatus).json({
    success: true,
    message: "Stock adjusted successfully.",
    data: responseData,
  });
});

/* =========================
   POST /api/slot-items/adjust-bulk
   Adds stock for multiple products in one slot
   Body: { slotId, items: [{ productId, deltaQty }] }
   ========================= */
export const adjustSlotItemsBulk = asyncHandler(async (req, res) => {
  const { slotId, items } = req.body || {};

  if (!mongoose.isValidObjectId(slotId)) {
    res.status(400);
    throw new Error("Invalid slot id.");
  }

  const normalizedItems = normalizeBulkAdjustItems(items, res);
  const productIds = normalizedItems.map((item) => item.productId);
  const session = await mongoose.startSession();
  let responseData = [];
  let responseSummary = {
    requestedCount: normalizedItems.length,
    successCount: 0,
    createdCount: 0,
    updatedCount: 0,
    failedCount: 0,
    failures: [],
  };

  try {
    await session.withTransaction(async () => {
      const slot = await Slot.findById(slotId)
        .select("_id label cbm")
        .session(session);
      if (!slot) {
        res.status(404);
        throw new Error("Slot not found.");
      }

      const reservedProductIds = await getReservedProductIds(
        slotId,
        productIds,
        session
      );
      if (reservedProductIds.size > 0) {
        res.status(409);
        throw new Error(
          "Stock adjustments are blocked while allocations are unresolved for this slot."
        );
      }

      const existingItems = await SlotItem.find({
        slot: slotId,
        product: { $in: productIds },
      }).session(session);
      const existingByProduct = new Map(
        existingItems.map((item) => [String(item.product), item])
      );

      const savedIds = [];
      let totalDeltaCbm = 0;
      let createdCount = 0;
      let updatedCount = 0;

      for (const entry of normalizedItems) {
        let item = existingByProduct.get(entry.productId);
        const previousQty = Number(item?.qty || 0);
        const previousCbm = Number(item?.cbm || 0);
        let wasNew = false;

        if (!item) {
          item = new SlotItem({
            product: entry.productId,
            slot: slotId,
            qty: entry.deltaQty,
          });
          wasNew = true;
        } else {
          item.qty = previousQty + entry.deltaQty;
        }

        const saved = await item.save({ session });
        const nextCbm = Number(saved.cbm || 0);
        const deltaCbm = nextCbm - previousCbm;
        totalDeltaCbm += deltaCbm;
        savedIds.push(saved._id);

        if (wasNew) {
          createdCount += 1;
        } else {
          updatedCount += 1;
        }

        const unitCbm = getUnitCbm(deltaCbm, entry.deltaQty);
        await logInventoryMovement(
          {
            type: "ADJUST_IN",
            product: entry.productId,
            slot: slotId,
            qty: entry.deltaQty,
            unitCbm: unitCbm || undefined,
            cbm: deltaCbm || undefined,
            actor: req.user?._id || null,
            meta: {
              bulk: true,
              previousQty,
              nextQty: Number(saved.qty) || 0,
            },
          },
          session
        );
      }

      if (totalDeltaCbm) {
        await applySlotOccupancyDelta(slotId, totalDeltaCbm, session);
      }

      const populatedItems = await SlotItem.find({ _id: { $in: savedIds } })
        .populate("product", "name sku")
        .populate("slot", "label store unit position")
        .session(session);
      const populatedById = new Map(
        populatedItems.map((item) => [String(item._id), item])
      );

      responseData = savedIds
        .map((id) => populatedById.get(String(id)))
        .filter(Boolean);
      responseSummary = {
        requestedCount: normalizedItems.length,
        successCount: responseData.length,
        createdCount,
        updatedCount,
        failedCount: 0,
        failures: [],
      };
    });
  } finally {
    session.endSession();
  }

  res.status(200).json({
    success: true,
    message: `Stock adjusted for ${responseSummary.successCount} SKU(s).`,
    data: responseData,
    summary: responseSummary,
  });
});

/* =========================
   POST /api/slot-items/correct-count
   Sets the actual counted qty for a product in a slot
   Body: { productId, slotId, actualQty, note }
   ========================= */
export const correctSlotItemCount = asyncHandler(async (req, res) => {
  const { productId, slotId, actualQty, note } = req.body || {};

  if (!mongoose.isValidObjectId(productId)) {
    res.status(400);
    throw new Error("Invalid product id.");
  }

  if (!mongoose.isValidObjectId(slotId)) {
    res.status(400);
    throw new Error("Invalid slot id.");
  }

  const actualValue = Number(actualQty);
  if (
    !Number.isFinite(actualValue) ||
    !Number.isInteger(actualValue) ||
    actualValue < 0
  ) {
    res.status(400);
    throw new Error("actualQty must be a non-negative integer.");
  }

  const cleanNote = typeof note === "string" ? note.trim() : "";
  const session = await mongoose.startSession();
  let responseData = null;
  let responseStatus = 200;

  try {
    await session.withTransaction(async () => {
      const slot = await Slot.findById(slotId)
        .select("_id label cbm returnCapacityCbm")
        .session(session);
      if (!slot) {
        res.status(404);
        throw new Error("Slot not found.");
      }

      let item = await SlotItem.findOne({
        product: productId,
        slot: slotId,
      }).session(session);

      const previousQty = Number(item?.qty || 0);
      const previousCbm = Number(item?.cbm || 0);
      if (slot.returnCapacityCbm > 0) {
        res.status(409);
        throw new Error("This slot has space held for a return. Finish or resolve that task before correcting the shelf count.");
      }
      const reservedQty = await getReservedQty(slotId, productId, session);
      const pickedRows = await OrderAllocation.find({ product: productId, slot: slotId, pickedQty: { $gt: 0 }, $or: [{ status: "Reserved" }, { status: { $exists: false } }] }).select("pickedQty").session(session).lean();
      const pendingPicked = pickedRows.reduce((sum, row) => sum + row.pickedQty, 0);
      if (pendingPicked > 0) { res.status(409); throw new Error(`${pendingPicked} collected units are still included in recorded stock. Finalize their orders or confirm their return before correcting this shelf count.`); }


      if (actualValue < reservedQty) {
        res.status(409);
        throw new Error(
          `Actual qty cannot be below reserved qty (${reservedQty}).`
        );
      }

      const deltaQty = actualValue - previousQty;
      if (deltaQty < 0 && !cleanNote) {
        res.status(400);
        throw new Error("Note is required when reducing stock.");
      }

      if (deltaQty === 0) {
        responseData = {
          slotItem: item,
          previousQty,
          actualQty: actualValue,
          deltaQty,
          reservedQty,
          movementType: null,
        };
        return;
      }

      if (!item) {
        item = new SlotItem({
          product: productId,
          slot: slotId,
          qty: actualValue,
        });
      } else {
        item.qty = actualValue;
      }

      const wasNew = item.isNew;
      let saved = null;
      let nextCbm = 0;
      if (actualValue === 0) {
        if (item && !item.isNew) {
          await item.deleteOne({ session });
        }
      } else {
        saved = await item.save({ session });
        nextCbm = Number(saved.cbm || 0);
      }

      const deltaCbm = nextCbm - previousCbm;
      if (deltaCbm) {
        await applySlotOccupancyDelta(slotId, deltaCbm, session);
      }

      const movementQty = Math.abs(deltaQty);
      const movementCbm = Math.abs(deltaCbm);
      const movementType = deltaQty > 0 ? "ADJUST_IN" : "ADJUST_OUT";
      const unitCbm = getUnitCbm(movementCbm, movementQty);

      await logInventoryMovement(
        {
          type: movementType,
          product: productId,
          slot: slotId,
          qty: movementQty,
          unitCbm: unitCbm || undefined,
          cbm: movementCbm || undefined,
          actor: req.user?._id || null,
          note: cleanNote || undefined,
          meta: {
            correction: true,
            previousQty,
            actualQty: actualValue,
            deltaQty,
            reservedQty,
          },
        },
        session
      );

      const populated = saved
        ? await SlotItem.findById(saved._id)
            .populate("product", "name sku")
            .populate("slot", "label store unit position")
            .session(session)
        : null;

      responseStatus = wasNew ? 201 : 200;
      responseData = {
        slotItem: populated || saved || null,
        previousQty,
        actualQty: actualValue,
        deltaQty,
        reservedQty,
        movementType,
      };
    });
  } finally {
    session.endSession();
  }

  res.status(responseStatus).json({
    success: true,
    message: "Stock count corrected successfully.",
    data: responseData,
  });
});

/* =========================
   POST /api/slot-items/move
   Moves slot items to another slot (full or partial quantities)
   Body: { fromSlotId, toSlotId, slotItemIds } OR { fromSlotId, toSlotId, moves: [{ slotItemId, qty }] }
   ========================= */
export const moveSlotItems = asyncHandler(async (req, res) => {
  const { fromSlotId, toSlotId, slotItemIds, moves } = req.body || {};

  if (!mongoose.isValidObjectId(fromSlotId)) {
    res.status(400);
    throw new Error("Invalid source slot id.");
  }
  if (!mongoose.isValidObjectId(toSlotId)) {
    res.status(400);
    throw new Error("Invalid target slot id.");
  }
  if (String(fromSlotId) === String(toSlotId)) {
    res.status(400);
    throw new Error("Source and target slots must be different.");
  }

  const hasMoves = Array.isArray(moves) && moves.length > 0;
  const moveMap = new Map();
  let uniqueIds = [];

  if (hasMoves) {
    for (const entry of moves) {
      const itemId = String(
        entry?.slotItemId || entry?.slotItem || entry?.id || ""
      );
      const qtyValue = Number(entry?.qty);
      if (!mongoose.isValidObjectId(itemId)) {
        res.status(400);
        throw new Error("One or more slot item ids are invalid.");
      }
      if (
        !Number.isFinite(qtyValue) ||
        !Number.isInteger(qtyValue) ||
        qtyValue <= 0
      ) {
        res.status(400);
        throw new Error("Move qty must be a positive integer.");
      }
      if (moveMap.has(itemId)) {
        res.status(400);
        throw new Error("Duplicate slot item ids are not allowed.");
      }
      moveMap.set(itemId, qtyValue);
    }

    uniqueIds = Array.from(moveMap.keys());
  } else {
    if (!Array.isArray(slotItemIds) || slotItemIds.length === 0) {
      res.status(400);
      throw new Error("Provide at least one slot item to move.");
    }

    uniqueIds = Array.from(
      new Set(slotItemIds.map((value) => String(value)))
    );
    const invalidId = uniqueIds.find(
      (value) => !mongoose.isValidObjectId(value)
    );
    if (invalidId) {
      res.status(400);
      throw new Error("One or more slot item ids are invalid.");
    }
  }

  const session = await mongoose.startSession();
  let movedCount = 0;

  try {
    await session.withTransaction(async () => {
      const [fromSlot, toSlot] = await Promise.all([
        Slot.findById(fromSlotId).select("_id label").session(session),
        Slot.findById(toSlotId).select("_id label").session(session),
      ]);

      if (!fromSlot) {
        res.status(404);
        throw new Error("Source slot not found.");
      }
      if (!toSlot) {
        res.status(404);
        throw new Error("Target slot not found.");
      }

      const slotItems = await SlotItem.find({
        _id: { $in: uniqueIds },
        slot: fromSlotId,
      }).session(session);

      if (slotItems.length !== uniqueIds.length) {
        res.status(404);
        throw new Error("One or more slot items were not found.");
      }

      const productIds = Array.from(
        new Set(slotItems.map((item) => String(item.product)))
      );
      const reservedExists = await hasReservedAllocations(
        fromSlotId,
        productIds,
        session
      );
      if (reservedExists) {
        res.status(409);
        throw new Error(
          "Reserved allocations must be cleared before moving stock."
        );
      }

      const targetItems = await SlotItem.find({
        slot: toSlotId,
        product: { $in: productIds },
      }).session(session);
      const targetByProduct = new Map(
        targetItems.map((item) => [String(item.product), item])
      );
      const occupancyDeltas = new Map();
      const addDelta = (slotKey, delta) => {
        const key = String(slotKey);
        occupancyDeltas.set(key, (occupancyDeltas.get(key) || 0) + delta);
      };

      for (const item of slotItems) {
        const qtyValue = Number(item.qty) || 0;
        const itemCbm = Number(item.cbm) || 0;
        if (qtyValue <= 0 || itemCbm <= 0) {
          await item.deleteOne({ session });
          continue;
        }

        const itemId = String(item._id);
        const qtyToMove = hasMoves ? moveMap.get(itemId) : qtyValue;
        if (!Number.isFinite(qtyToMove) || qtyToMove <= 0) {
          continue;
        }
        if (qtyToMove > qtyValue) {
          res.status(400);
          throw new Error(
            "Move qty exceeds on-hand qty for one or more items."
          );
        }

        const productKey = String(item.product);
        const existingTarget = targetByProduct.get(productKey);
        const unitCbm = getUnitCbm(itemCbm, qtyValue);
        const movedCbm = unitCbm * qtyToMove;

        if (movedCbm) {
          addDelta(fromSlotId, -movedCbm);
          addDelta(toSlotId, movedCbm);
        }

        if (existingTarget) {
          existingTarget.qty = Number(existingTarget.qty || 0) + qtyToMove;
          await existingTarget.save({ session });
        } else {
          if (qtyToMove === qtyValue) {
            item.slot = toSlotId;
            await item.save({ session });
            targetByProduct.set(productKey, item);
          } else {
            const movedItem = new SlotItem({
              product: item.product,
              slot: toSlotId,
              qty: qtyToMove,
            });
            const saved = await movedItem.save({ session });
            targetByProduct.set(productKey, saved);
          }
        }

        if (qtyToMove < qtyValue) {
          item.qty = qtyValue - qtyToMove;
          await item.save({ session });
        } else if (qtyToMove === qtyValue && existingTarget) {
          await item.deleteOne({ session });
        }

        await logInventoryMovement(
          {
            type: "MOVE",
            product: item.product,
            fromSlot: fromSlotId,
            toSlot: toSlotId,
            qty: qtyToMove,
            unitCbm: unitCbm || undefined,
            cbm: movedCbm || undefined,
            actor: req.user?._id || null,
          },
          session
        );

        movedCount += 1;
      }

      for (const [slotKey, delta] of occupancyDeltas.entries()) {
        if (!delta) continue;
        await applySlotOccupancyDelta(slotKey, delta, session);
      }
    });
  } finally {
    session.endSession();
  }

  res.status(200).json({
    success: true,
    message: "Slot items moved successfully.",
    data: { moved: movedCount },
  });
});

/* =========================
   POST /api/slot-items/clear
   Deletes selected slot items from a slot
   Body: { slotId, slotItemIds }
   ========================= */
export const clearSlotItems = asyncHandler(async (req, res) => {
  const { slotId, slotItemIds } = req.body || {};

  if (!mongoose.isValidObjectId(slotId)) {
    res.status(400);
    throw new Error("Invalid slot id.");
  }
  if (!Array.isArray(slotItemIds) || slotItemIds.length === 0) {
    res.status(400);
    throw new Error("Provide at least one slot item to clear.");
  }

  const uniqueIds = Array.from(
    new Set(slotItemIds.map((value) => String(value)))
  );
  const invalidId = uniqueIds.find(
    (value) => !mongoose.isValidObjectId(value)
  );
  if (invalidId) {
    res.status(400);
    throw new Error("One or more slot item ids are invalid.");
  }

  const session = await mongoose.startSession();
  let deletedCount = 0;

  try {
    await session.withTransaction(async () => {
      const slot = await Slot.findById(slotId).select("_id").session(session);
      if (!slot) {
        res.status(404);
        throw new Error("Slot not found.");
      }

      const slotItems = await SlotItem.find({
        _id: { $in: uniqueIds },
        slot: slotId,
      }).session(session);

      if (slotItems.length !== uniqueIds.length) {
        res.status(404);
        throw new Error("One or more slot items were not found.");
      }

      const totalCbm = slotItems.reduce(
        (sum, item) => sum + (Number(item.cbm) || 0),
        0
      );
      const productIds = Array.from(
        new Set(slotItems.map((item) => String(item.product)))
      );
      const reservedExists = await hasReservedAllocations(
        slotId,
        productIds,
        session
      );
      if (reservedExists) {
        res.status(409);
        throw new Error(
          "Reserved allocations must be cleared before clearing stock."
        );
      }

      for (const item of slotItems) {
        const qtyValue = Number(item.qty) || 0;
        if (qtyValue <= 0) continue;
        const itemCbm = Number(item.cbm) || 0;
        const unitCbm = getUnitCbm(itemCbm, qtyValue);
        await logInventoryMovement(
          {
            type: "ADJUST_OUT",
            product: item.product,
            slot: slotId,
            qty: qtyValue,
            unitCbm: unitCbm || undefined,
            cbm: itemCbm || undefined,
            actor: req.user?._id || null,
          },
          session
        );
      }

      const result = await SlotItem.deleteMany({
        _id: { $in: uniqueIds },
        slot: slotId,
      }).session(session);

      deletedCount = result?.deletedCount || 0;
      if (totalCbm) {
        await applySlotOccupancyDelta(slotId, -totalCbm, session);
      }
    });
  } finally {
    session.endSession();
  }

  res.status(200).json({
    success: true,
    message: "Slot items cleared successfully.",
    data: { deleted: deletedCount },
  });
});
