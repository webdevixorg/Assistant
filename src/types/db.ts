export type ListStatus = 'BUY_NOW' | 'BUY_SOON' | 'STOCKED' | 'EXCLUDE_ONEOFF' | 'EXCLUDE_LAPSED';

export interface UnifiedProduct {
  unified_product_id: string;
  unified_product_name: string;
  department: string;
  unit_of_measure: string | null;
  sku_count: number;
  linked_skus: string;
  stores_sold: string;
  raw_descriptions: string | null;
  purchase_count: number;
  total_qty_purchased: number;
  total_gross_spend_lkr: number;
  total_discount_lkr: number;
  total_net_spend_lkr: number;
  min_unit_price: number;
  max_unit_price: number;
  latest_unit_price: number;
  latest_purchase_store: string;
  avg_interval_days: number | null;
  monthly_run_rate: number;
  forecast_30d_qty: number;
  forecast_30d_spend: number;
  velocity_tier: 'High' | 'Medium' | 'Low' | string;
}

export interface ProductSku {
  item_code: string;
  unified_product_id: string;
  raw_sku_code: string;
  store_brand: string;
  product_name: string;
  department: string;
  unit_of_measure: string | null;
  purchase_count: number;
  total_qty_purchased: number;
  total_net_spend_lkr: number;
  avg_interval_days: number | null;
  monthly_run_rate: number;
  forecast_30d_qty: number;
  latest_unit_price: number;
  forecast_30d_spend: number;
  velocity_tier: string;
}

export interface ReceiptHeader {
  receipt_id: string;
  transaction_date: string;
  store_brand: string;
  outlet_location: string;
  gross_amount: number;
  discount_amount: number;
  net_paid: number;
  payment_method: string | null;
  loyalty_points_earned: number | null;
  cashier_terminal_notes: string | null;
  store_address: string | null;
  loyalty_balance: number | null;
  source_filename: string | null;
}

export interface ItemizedTransaction {
  line_id: number;
  transaction_date: string;
  transaction_time: string | null;
  receipt_id: string;
  store_brand: string;
  outlet_location: string;
  unified_product_id: string;
  catalog_item_code: string;
  raw_item_code: string | null;
  product_name: string;
  promotion_discount: string | null;
  qty: number;
  unit_price_lkr: number;
  gross_amount_lkr: number;
  discount_amount_lkr: number;
  net_amount_lkr: number;
  payment_method: string | null;
  source_filename: string | null;
}

export interface StoreSavingsRow {
  store_brand: string;
  total_visits: number;
  total_gross: number;
  total_savings: number;
  total_net_paid: number;
  effective_discount_pct: number;
}

export interface DepartmentForecastRow {
  department: string;
  combined_products_tracked: number;
  total_store_skus: number;
  total_line_item_purchases: number;
  historical_net_spend_lkr: number;
  total_forecast_units: number;
  total_forecast_lkr: number;
}

export interface PantryUtilizationItem {
  unified_product_id: string;
  unified_product_name: string;
  department: string;
  unit_of_measure: string | null;
  purchase_count: number;
  cycle_days: number;
  last_purchased: string;
  days_since_last: number;
  auto_utilization_pct: number;
  effective_utilization_pct: number;
  is_manual_override: boolean;
  due_ratio: number;
  days_remaining: number;
  effective_status: 'BUY_NOW' | 'BUY_SOON' | 'STOCKED';
  recommended_qty: number;
  latest_unit_price: number;
  latest_purchase_store: string;
  velocity_tier: string;
}

export interface UtilizationOverride {
  manual_utilization_pct: number;
  note?: string;
  updated_at: string;
}

export interface RefillLineInput {
  unified_product_id?: string;
  product_name: string;
  department: string;
  unit_of_measure: string;
  qty: number;
  unit_price_lkr: number;
  discount_amount_lkr: number;
}

export interface RefillReceiptInput {
  receipt_id: string;
  transaction_date: string;
  transaction_time: string;
  store_brand: 'Keells Super' | 'Glomark';
  outlet_location: string;
  payment_method: string;
  lines: RefillLineInput[];
}

export interface DashboardData {
  provider: 'neon';
  products: UnifiedProduct[];
  skus: ProductSku[];
  receipts: ReceiptHeader[];
  transactions: ItemizedTransaction[];
  storeSavings: StoreSavingsRow[];
  departmentForecast: DepartmentForecastRow[];
  remoteOverrides: Record<string, UtilizationOverride>;
}

export interface AiUtilizationAction {
  type: 'set_utilization' | 'refill' | 'add_custom';
  unified_product_id: string | null;
  product_name: string;
  utilization_pct: number;
  qty?: number;
}
