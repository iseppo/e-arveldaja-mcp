export interface LyPosting {
  accounts_id: number;
  accounts_dimensions_id?: number;
  type: "D" | "C";
  amount: number;
}

export interface LightyearSuppressedWarnings {
  already_booked: number;
  skipped_ticker: number;
}
