import { isCoffeeVenueCategory } from '../../../../../engine/page/sf-resident-roster.ts'
import { isSupermarketCategory } from '../../../../../engine/page/interior-blueprint.ts'
import type { ShoppingItem, DeliveryOrder } from './types.ts'

export const DELAY_EXCUSES = [
  'Just 2 more minutes, bro.',
  'Kitchen is bagging it right now...',
  'Oh wait, we didn\'t start the fries yet.',
  'Tablet was offline — putting it in now!',
  'Chef is plating it, hang tight 3 mins.',
]

const MARKET_CATALOG: Record<ShoppingItem['category'], readonly { name: string; price: number; aisleNumber: number; aisleName: string; heavy?: boolean; fragile?: boolean }[]> = {
  produce: [
    { name: 'Organic Avocados', price: 5, aisleNumber: 1, aisleName: 'PRODUCE' },
    { name: 'Honeycrisp Apples', price: 4, aisleNumber: 1, aisleName: 'PRODUCE' },
    { name: 'Heirloom Tomatoes', price: 5, aisleNumber: 1, aisleName: 'PRODUCE' },
    { name: 'Baby Spinach Box', price: 4, aisleNumber: 1, aisleName: 'PRODUCE' },
  ],
  bakery: [
    { name: 'SF Sourdough Loaf', price: 7, aisleNumber: 2, aisleName: 'BAKERY', fragile: true },
    { name: 'Almond Croissants', price: 6, aisleNumber: 2, aisleName: 'BAKERY', fragile: true },
    { name: 'Everything Bagels', price: 5, aisleNumber: 2, aisleName: 'BAKERY' },
    { name: 'Blueberry Muffins', price: 6, aisleNumber: 2, aisleName: 'BAKERY', fragile: true },
  ],
  pantry: [
    { name: 'Colonel Crunch Cereal', price: 6, aisleNumber: 3, aisleName: 'CEREAL & PANTRY' },
    { name: 'Spicy Ramen 4-Pack', price: 8, aisleNumber: 3, aisleName: 'CEREAL & PANTRY' },
    { name: 'Olive Oil Bottle', price: 11, aisleNumber: 3, aisleName: 'CEREAL & PANTRY', fragile: true },
    { name: 'Espresso Roast Beans', price: 12, aisleNumber: 3, aisleName: 'CEREAL & PANTRY' },
  ],
  snacks: [
    { name: 'Kettle Chips Bag', price: 4, aisleNumber: 4, aisleName: 'SNACKS & DRINKS' },
    { name: 'Sparkling Water 12-Pack', price: 9, aisleNumber: 4, aisleName: 'SNACKS & DRINKS', heavy: true },
    { name: 'Dark Chocolate Bar', price: 5, aisleNumber: 4, aisleName: 'SNACKS & DRINKS' },
    { name: 'Crispy Tortilla Chips', price: 5, aisleNumber: 4, aisleName: 'SNACKS & DRINKS' },
  ],
  dairy: [
    { name: 'Pasture Eggs (Fragile)', price: 7, aisleNumber: 5, aisleName: 'DAIRY & COLD', fragile: true },
    { name: 'Oat Milk Half-Gal', price: 5, aisleNumber: 5, aisleName: 'DAIRY & COLD' },
    { name: 'Greek Yogurt Cup', price: 6, aisleNumber: 5, aisleName: 'DAIRY & COLD' },
    { name: 'Aged Cheddar Block', price: 8, aisleNumber: 5, aisleName: 'DAIRY & COLD' },
  ],
}

export function buildMenuSpecs(category: string, rng: () => number, forceOpts?: { pizza?: boolean; soup?: boolean; supermarket?: boolean }): {
  items: DeliveryOrder['itemSpecs']
  shoppingList: ShoppingItem[]
} {
  if (forceOpts?.supermarket || isSupermarketCategory(category)) {
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]
    const chosen: { cat: ShoppingItem['category']; spec: (typeof MARKET_CATALOG)['produce'][number] }[] = [
      { cat: 'produce', spec: pick(MARKET_CATALOG.produce) },
      { cat: 'bakery', spec: pick(MARKET_CATALOG.bakery) },
      { cat: 'pantry', spec: pick(MARKET_CATALOG.pantry) },
      { cat: 'dairy', spec: pick(MARKET_CATALOG.dairy) },
    ]
    if (rng() > 0.45) {
      chosen[2] = { cat: 'snacks', spec: pick(MARKET_CATALOG.snacks) }
    }
    const shoppingList: ShoppingItem[] = chosen.map((c, idx) => ({
      id: `sh-${idx + 1}`,
      name: c.spec.name,
      price: c.spec.price,
      aisleNumber: c.spec.aisleNumber,
      aisleName: c.spec.aisleName,
      category: c.cat,
      collected: false,
      heavy: c.spec.heavy,
      fragile: c.spec.fragile,
    }))
    return {
      shoppingList,
      items: [
        { name: `${shoppingList[2].name} & Pantry Bag`, emoji: '🛒', kind: 'groceries_heavy', baseW: 2, baseH: 1, weight: 5, fragile: false, isLiquid: false, hot: false, cold: false },
        { name: `${shoppingList[3].name}, ${shoppingList[1].name}`, emoji: '🥚', kind: 'groceries_fragile', baseW: 1, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: false, cold: true },
      ],
    }
  }
  if (forceOpts?.pizza || category === 'pizza') {
    const out: DeliveryOrder['itemSpecs'] = [
      { name: 'XL Pepperoni Pizza', emoji: '🍕', kind: 'pizza', baseW: 2, baseH: 1, weight: 2, fragile: true, isLiquid: false, hot: true, cold: false },
    ]
    if (forceOpts?.soup || rng() > 0.45) {
      out.push({ name: 'Hot Marinara Soup Cup', emoji: '🍲', kind: 'soup', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: true, hot: true, cold: false })
    }
    return { items: out, shoppingList: [] }
  }
  if (forceOpts?.soup) {
    return {
      items: [
        { name: 'Spicy Tonkotsu Ramen', emoji: '🍜', kind: 'soup', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: true, hot: true, cold: false },
        { name: 'Crispy Gyoza Box', emoji: '🥟', kind: 'tacos', baseW: 1, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: true, cold: false },
      ],
      shoppingList: [],
    }
  }
  if (isCoffeeVenueCategory(category) || category === 'bakery') {
    return {
      items: [
        { name: 'Hot Oat Latte', emoji: '☕', kind: 'drink', baseW: 1, baseH: 1, weight: 1, fragile: false, isLiquid: true, hot: true, cold: false },
        { name: 'Almond Croissant Box', emoji: '🥐', kind: 'pastry', baseW: 1, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: false, cold: false },
      ],
      shoppingList: [],
    }
  }
  if (category === 'burger') {
    return {
      items: [
        { name: 'Double Smashburger Combo', emoji: '🍔', kind: 'burger', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: false, hot: true, cold: false },
        { name: 'Vanilla Milkshake', emoji: '🥤', kind: 'drink', baseW: 1, baseH: 1, weight: 1, fragile: false, isLiquid: true, hot: false, cold: true },
      ],
      shoppingList: [],
    }
  }
  if (category === 'ice_cream') {
    return {
      items: [
        { name: 'Artisan Gelato Pint', emoji: '🍨', kind: 'ice_cream', baseW: 1, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: false, cold: true },
      ],
      shoppingList: [],
    }
  }
  // Restaurant / Ramen / Sushi / Tacos mix
  const roll = rng()
  if (roll < 0.35) {
    return {
      items: [
        { name: 'Spicy Tonkotsu Ramen', emoji: '🍜', kind: 'soup', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: true, hot: true, cold: false },
        { name: 'Karaage Chicken Bowl', emoji: '🍗', kind: 'burger', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: false, hot: true, cold: false },
      ],
      shoppingList: [],
    }
  }
  if (roll < 0.68) {
    return {
      items: [
        { name: 'Super Carne Asada Burrito', emoji: '🌯', kind: 'tacos', baseW: 1, baseH: 1, weight: 2, fragile: false, isLiquid: false, hot: true, cold: false },
        { name: 'Horchata Cup', emoji: '🥤', kind: 'drink', baseW: 1, baseH: 1, weight: 1, fragile: false, isLiquid: true, hot: false, cold: true },
      ],
      shoppingList: [],
    }
  }
  return {
    items: [
      { name: 'Omakase Sushi Platter', emoji: '🍣', kind: 'sushi', baseW: 2, baseH: 1, weight: 1, fragile: true, isLiquid: false, hot: false, cold: true },
      { name: 'Miso Soup Cup', emoji: '🍲', kind: 'soup', baseW: 1, baseH: 1, weight: 1, fragile: false, isLiquid: true, hot: true, cold: false },
    ],
    shoppingList: [],
  }
}
