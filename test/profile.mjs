// An example profile, the setup this app was first built for: a stipend paid in arrears into one bank, freelance /
// contract pay into another, a monthly mutual-fund SIP. Tests run against it; a new user's onboarding produces their own.
import { withDefaults } from '../web/budget.js';

export const PROFILE = withDefaults({
  onboarded: true, incomeName: 'Stipend', sideIncomeName: 'Contract',
  stipendBank: 'SC', contractBank: 'ICICI', spendPct: 30, graceDays: 5,
  mfFixed: 1500, stocksPct: 80, sipDay: 15, sipAmount: 1500, sipBank: 'ICICI', sipBuffer: 500,
});
