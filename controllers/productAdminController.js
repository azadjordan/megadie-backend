import StockReturn from '../models/stockReturnModel.js';
import { ribbonCbm, ribbonStorage } from '../utils/ribbonStorage.js';
import { rebuildSlotVolumes } from '../utils/rebuildSlotVolumes.js';
// controllers/productAdminController.js
import Product from "../models/productModel.js";
import Category from "../models/categoryModel.js";
import SlotItem from "../models/slotItemModel.js";
import Slot from "../models/slotModel.js";
import { transaction, ReservationError } from "../utils/orderReservations.js";
import OrderAllocation from "../models/orderAllocationModel.js";
import PriceRule from "../models/priceRuleModel.js";
import asyncHandler from "../middleware/asyncHandler.js";
import {
  buildProductFilter,
  parsePagination,
  buildSort,
} from "./productController.js";
import {
  PRODUCT_TYPES,
  TAGS,
  SIZES,
  GRADES,
  VARIANTS,
  FINISHES,
  PACKING_UNITS,
  ribbonCatalogCodes,
  SKU_TOKENS,
} from "../constants.js";
import { buildName, buildSku } from "../utils/productNaming.js";
import { isAllowedProductVariant, tapeVariantMessage, variantsByProductType } from '../utils/productVariantPolicy.js';

const ensureValidPriceRule = async (res, rawRule) => {
  const rule = String(rawRule || "").trim();
  if (!rule) {
    res.status(400);
    throw new Error("priceRule is required.");
  }

  const exists = await PriceRule.findOne({ code: rule }).select("_id").lean();
  if (!exists) {
    res.status(400);
    throw new Error("priceRule must match an existing price rule.");
  }

  return rule;
};

/* =========================
   GET /api/products/meta
   Private/Admin
   Returns product enums and catalog codes for create/edit UI
   ========================= */
export const getProductMeta = asyncHandler(async (_req, res) => {
  res.status(200).json({
    success: true,
    message: "Product meta retrieved successfully.",
    data: {
      productTypes: PRODUCT_TYPES,
      ribbonStorage,
      sizes: SIZES,
      grades: GRADES,
      variants: VARIANTS,
      variantsByProductType,
      finishes: FINISHES,
      packingUnits: PACKING_UNITS,
      tags: TAGS,
      ribbonCatalogCodes,
      skuTokens: SKU_TOKENS,
    },
  });
});

/* =========================
   POST /api/products/preview
   Private/Admin
   Returns sku + name preview using backend logic
   ========================= */
export const previewProduct = asyncHandler(async (req, res) => {
  const payload = { ...(req.body || {}) };
  const categoryId = payload.category || payload.categoryId;
  if (!categoryId) {
    res.status(400);
    throw new Error("Category is required for preview.");
  }

  const category = await Category.findById(categoryId)
    .select("key label productType")
    .lean();
  if (!category) {
    res.status(404);
    throw new Error("Category not found.");
  }

  const productType = category.productType;
  if (productType === 'Double Face Tape' && !isAllowedProductVariant(productType, payload.variant)) {
    res.status(400); throw new Error(tapeVariantMessage);
  }
  const sku = buildSku(
    {
      productType,
      categoryKey: category.key,
      size: payload.size,
      color: payload.color,
      catalogCode: payload.catalogCode,
      variant: payload.variant,
      grade: payload.grade,
      finish: payload.finish,
      packingUnit: payload.packingUnit,
    },
    SKU_TOKENS
  );

  const name = buildName({
    productType,
    categoryLabel: category.label || category.key,
    size: payload.size,
    color: payload.color,
    finish: payload.finish,
    packingUnit: payload.packingUnit,
    grade: payload.grade,
  });

  res.status(200).json({
    success: true,
    message: "Preview generated successfully.",
    data: { sku, name },
  });
});

/* =========================
   POST /api/products
   Private/Admin
   Create a new product
   ========================= */
export const createProduct = asyncHandler(async (req, res) => {
  const payload = { ...(req.body || {}) };
  payload.priceRule = await ensureValidPriceRule(res, payload.priceRule);

  const product = new Product(payload); // model handles validation + sku + name
  const created = await product.save();

  res.setHeader("Location", `/api/products/${created._id}`);

  res.status(201).json({
    success: true,
    message: "Product created successfully.",
    data: created,
  });
});

/* =========================
   GET /api/products/admin
   Private/Admin
   Filtered products for admin view (optional pagination)
   ========================= */
export const getProductsAdmin = asyncHandler(async (req, res) => {
  const { productType } = req.query;

  const hasPaging = !!(req.query.page || req.query.limit);
  const { page, limit, skip } = parsePagination(req, {
    defaultLimit: 50,
    maxLimit: 200,
  });

  const filter = await buildProductFilter(req, { forAdmin: true });
  const sort = buildSort(productType);

  if (hasPaging) {
    const [total, products] = await Promise.all([
      Product.countDocuments(filter),
      Product.find(filter)
        .populate("category", "name displayName productType key")
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const totalPages = Math.max(Math.ceil(total / limit), 1);

    return res.status(200).json({
      success: true,
      message: "Products (admin) retrieved successfully.",
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasPrev: page > 1,
        hasNext: page < totalPages,
      },
      data: products,
    });
  }

  const products = await Product.find(filter)
    .populate("category", "name displayName productType key")
    .sort(sort)
    .lean();

  res.status(200).json({
    success: true,
    message: "Products (admin) retrieved successfully.",
    data: products,
  });
});

/* =========================
   PUT /api/products/:id
   Private/Admin
   Update product (auto-rebuilds sku & name via model hook)
   ========================= */
export const updateProduct = asyncHandler(async (req, res) => {
  const { updated, changes } = await transaction(async session => {
    const product = await Product.findById(req.params.id).session(session);
    if (!product) {
      res.status(404);
      throw new Error("Product not found.");
    }

    const incoming = { ...(req.body || {}) };
    if (Object.prototype.hasOwnProperty.call(incoming, "priceRule")) {
      incoming.priceRule = await ensureValidPriceRule(res, incoming.priceRule);
    }
    const originalCbm = product.cbm;
    const originalCategory = product.category;
    const wasRibbon = product.productType === "Ribbon";
    const changes = {};

    Object.keys(incoming).forEach((key) => {
      // Skip immutable / derived fields
      if (['_id', 'id', 'sku', 'inventoryRevision'].includes(key)) return;

      const before = product[key];
      if (key === 'category' && String(before) === String(incoming[key])) return;
      const after = incoming[key] ?? before;

      const changed =
        (before instanceof Date &&
          after instanceof Date &&
          +before !== +after) ||
        (!(before instanceof Date) && before !== after);

      if (changed) {
        changes[key] = { from: before ?? null, to: after ?? null };
        product[key] = after;
      }
    });

    if (['cbm','size','packingUnit','category','productType'].some(key => Object.hasOwn(changes, key))) {
      const category = await Category.findById(product.category).select('key productType').session(session).lean();
      const automatic = ribbonCbm(product, category);
      if (automatic !== null) product.cbm = automatic;
      else if (wasRibbon && (changes.packingUnit || changes.size || String(originalCategory) !== String(product.category)) &&
        (incoming.cbm == null || incoming.cbm === '')) {
        throw new ReservationError('Enter the volume for the new packing unit.', 400);
      }
      if (originalCbm !== product.cbm) changes.cbm = { from: originalCbm, to: product.cbm };
      else delete changes.cbm;
    }
    const affectsShelfStock = ['cbm', 'packingUnit', 'productType', 'category', 'size', 'color', 'variant', 'grade', 'finish', 'catalogCode'].some(key => Object.hasOwn(changes, key));
    if (affectsShelfStock) {
      if (changes.cbm && await StockReturn.exists({ state: 'active', $or: [
        { 'lines.product': product._id }, { 'reservations.product': product._id },
      ] }).session(session)) {
        throw new ReservationError('Finish the active return before changing this product volume.');
      }
      const slots = await SlotItem.distinct('slot', { product: product._id, qty: { $gt: 0 } }).session(session);
      if (await Slot.exists({ _id: { $in: slots }, $or: [{ makeSpaceJob: { $ne: null } }, { slotInspection: { $ne: null } }] }).session(session)) {
        throw new ReservationError('This product is in an active inventory check or move. Finish the task before changing its measurements or SKU details.');
      }
    }
    const updated = await product.save({ session });
    if (updated.cbm !== originalCbm) {
      const ids = await SlotItem.distinct('slot', { product: updated._id }).session(session);
      await rebuildSlotVolumes({ _id: { $in: ids } }, session);
    }
    return { updated, changes };
  });

  const changedKeys = Object.keys(changes);
  const message = changedKeys.length
    ? `Product updated successfully (${changedKeys.join(", ")}).`
    : "Product saved (no changes detected).";

  res.status(200).json({
    success: true,
    message,
    changed: changes,
    data: updated,
  });
});

/* =========================
   DELETE /api/products/:id
   Private/Admin
   Delete product
   ========================= */
export const deleteProduct = asyncHandler(async (req, res) => {
  const snapshot = await transaction(async session => {
    // Inspection corrections and catalog deletion must serialize on the same
    // product, including an item with no recorded stock before the inspection.
    const product = await Product.findOneAndUpdate({ _id: req.params.id },
      { $inc: { inventoryRevision: 1 } }, { new: true, session, timestamps: false });
    if (!product) throw new ReservationError("Product not found.", 404);
    const slotCount = await SlotItem.countDocuments({ product: product._id }).session(session);
    const allocationCount = await OrderAllocation.countDocuments({ product: product._id }).session(session);
    if (slotCount > 0 || allocationCount > 0) {
      throw new ReservationError(`Cannot delete product while it is linked to slots (${slotCount}) or allocations (${allocationCount}).`);
    }
    const result = { productId: product._id, name: product.name, sku: product.sku };
    await product.deleteOne({ session });
    return result;
  });

  res.status(200).json({
    success: true,
    message: "Product deleted successfully.",
    data: snapshot,
  });
});
