export const goodsTypes = ['Box', 'Bag', 'Parcel', 'Pallet', 'Envelope', 'Crate', 'Other'];
export const maxGoodsRows = 8;
export const maxGoodsDescription = 80;
export const maxGoodsQuantity = 999;

export function formatGoods({ type, quantity, description }) {
  const label = quantity === 1 ? type : type === 'Box' ? 'Boxes' : type === 'Other' ? 'Other items' : type + 's';
  return quantity + ' × ' + label + (description ? ' — ' + description : '');
}
