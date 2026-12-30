// Domain types. Money is always integer cents in the account's own currency; "no reference" is 0.

export type AccountType = 'bank' | 'cash' | 'credit' | 'asset' | 'liability';
export type CatType = 'exp' | 'inc';

export interface Account {
  id: number;
  name: string;
  type: AccountType;
  /** Free-form group, e.g. "Savings & FDs"; empty for none. */
  group: string;
  opening: number;
  sort: number;
  /** ISO 4217 code; the account's amounts are in this currency. */
  currency: string;
  /** Left out of the Overview and new-transaction pickers; still counted in totals. */
  hidden: boolean;
  /** Free-form labels shown beside the name ("joint", "emergency fund"). */
  tags: string[];
  /** Annual rate in percent (interest paid, or how fast its value grows); null for none. */
  rate: number | null;
}

export interface Category {
  id: number;
  name: string;
  parent: number;
  type: CatType;
  color: string | null;
}

export interface Payee {
  id: number;
  name: string;
  /** Memo patterns: a transaction saved without a payee gets this one when its memo contains one (whole words, any case). */
  match: string[];
}

export interface Split {
  cat: number;
  memo: string;
  amount: number;
}

export interface Txn {
  id: number;
  /** GMT day, so totals and charts are the same wherever they're opened. */
  date: string;
  /** GMT time of day, "HH:MM"; null when it isn't known (then `date` is the day the source gave). */
  time: string | null;
  acc: number;
  /** Destination account for transfers, else 0. */
  xfer: number;
  amount: number;
  /** For transfers: what arrived in `xfer`, in its currency. Null means -amount. */
  xamt: number | null;
  pay: string;
  info: string;
  payee: number;
  cat: number;
  memo: string;
  tags: string[];
  splits: Split[] | null;
}

export interface LedgerData {
  accounts: Account[];
  cats: Category[];
  payees: Payee[];
  txns: Txn[];
}

export const ACCOUNT_TYPES: [AccountType, string][] = [
  ['bank', 'Bank'],
  ['cash', 'Cash'],
  ['credit', 'Credit card'],
  ['asset', 'Assets'],
  ['liability', 'Liabilities'],
];

export const PAYMENTS = [
  'None', 'Credit card', 'Check', 'Cash', 'Bank transfer', 'Debit card', 'Standing order',
  'Electronic payment', 'Deposit', 'FI fee', 'Direct debit',
];

export const PALETTE = [
  'oklch(0.56 0.09 155)', 'oklch(0.72 0.13 80)', 'oklch(0.6 0.11 245)', 'oklch(0.64 0.14 30)',
  'oklch(0.58 0.13 305)', 'oklch(0.65 0.1 195)', 'oklch(0.7 0.12 120)', 'oklch(0.62 0.12 355)',
];

/**
 * Colour for the nth-biggest item in a ranked list. Hues step by the golden angle, so every item
 * gets its own colour and neighbours are always far apart; lightness also varies to separate them.
 */
export const rankColor = (i: number) =>
  `oklch(${[0.64, 0.74, 0.56][i % 3]} 0.13 ${Math.round((25 + i * 137.508) % 360)})`;
export const OTHER = 'oklch(0.62 0.01 150)';

/** Offered on first run so a new account isn't empty. */
export const STARTER_CATEGORIES: { name: string; type: CatType; color: string; subs: string[] }[] = [
  { name: 'Housing', type: 'exp', color: PALETTE[0], subs: ['Rent', 'Electricity', 'Internet & phone', 'Household'] },
  { name: 'Food', type: 'exp', color: PALETTE[1], subs: ['Groceries', 'Dining out', 'Coffee'] },
  { name: 'Transport', type: 'exp', color: PALETTE[2], subs: ['Fuel', 'Rideshare', 'Car insurance'] },
  { name: 'Shopping', type: 'exp', color: PALETTE[3], subs: ['General', 'Clothing', 'Electronics'] },
  { name: 'Entertainment', type: 'exp', color: PALETTE[4], subs: ['Subscriptions', 'Events'] },
  { name: 'Health', type: 'exp', color: PALETTE[5], subs: ['Pharmacy', 'Fitness'] },
  { name: 'Bank & fees', type: 'exp', color: OTHER, subs: ['Fees'] },
  { name: 'Salary', type: 'inc', color: PALETTE[0], subs: [] },
  { name: 'Interest', type: 'inc', color: PALETTE[6], subs: [] },
  { name: 'Refunds', type: 'inc', color: PALETTE[5], subs: [] },
  { name: 'Gifts', type: 'inc', color: PALETTE[1], subs: [] },
];
