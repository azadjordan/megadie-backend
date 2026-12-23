// Effective volume per sellable unit, including the space lost inside its carton.
export const cartonCbm = 0.01651653;
export const standardShelfCbm = 6 * cartonCbm;
export const organizationLimit = capacity => capacity * 0.9;
export const rollsPerCarton = Object.freeze({ '1/2 inch': 21, '3/4 inch': 16, '1 inch': 13 });
export const ribbonStorage = {
  materials: ['grosgrain', 'satin'],
  packingUnit: '100yd Roll',
  profiles: Object.fromEntries(Object.entries(rollsPerCarton).map(([size, count]) =>
    [size, { count, cbm: cartonCbm / count }])),
};

export function ribbonCbm(product, category) {
  if (category?.productType !== 'Ribbon' || !ribbonStorage.materials.includes(category.key) ||
      product.packingUnit !== ribbonStorage.packingUnit) return null;
  return ribbonStorage.profiles[product.size]?.cbm ?? null;
}
