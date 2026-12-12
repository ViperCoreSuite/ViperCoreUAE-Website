-- Migration 0011: the one-time 7-day plan (Rs 5, no mandate).
-- Apply to every edition database, e.g.:
--   npx wrangler d1 execute vipercore-releases-india-restaurant --remote --file=migrations/0011_week_plan.sql
--
-- billing_accounts.plan may only be 'monthly' or 'yearly' (a CHECK that SQLite
-- cannot alter). plan_code records what was really bought: 'week', 'monthly'
-- or 'yearly'. For a week plan, razorpay_subscription_id holds the Razorpay
-- order id and status becomes 'paid'.

ALTER TABLE billing_accounts ADD COLUMN plan_code TEXT;
UPDATE billing_accounts SET plan_code = plan WHERE plan_code IS NULL;
