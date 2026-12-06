<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="brand/wordmark-dark.png"><img src="brand/wordmark-light.png" width="360" alt="Hisaabdaar, हिसाबदार"></picture></p>

# Hisaabdaar (हिसाबदार): track spending, investments and your daily allowance in one private app

**Private, self-hosted personal finance management app for Indians.**

*Hisaabdaar* (हिसाबदार) means "the one who keeps the accounts".

My money was being drained and I had no idea what exactly was hogging my finances. After a lot of research, I never found an app tailored to my needs. So one evening I got bored and, with the power of Claude, built one: private, self-hosted, encrypted, and accessible by nobody but me. It tracks all of my finances: investments, income and expenses. On top of that, based on the rules I set, it calculates how much I am allowed to spend per day and per month.

To solve my original problem, I asked Claude to build a tagging system that reads each transaction and automatically tags what kind of expense it was.

There is a learning curve, but I have tried to make sure you can start tracking your finances within 30 minutes of self-hosting the app.

Oh, and if you have recurring payments, it reminds you to keep enough balance in your savings account. (Mostly savings accounts, since I am a student with no credit with the banking moguls yet.)

## Screenshots

The demo and screenshots use made-up data. The screenshots follow your GitHub theme (light or dark).

<p align="center"><img src="screenshots/demo.gif" width="280" alt="Demo: unlock, see today's allowance, sort two payments to a friend, then open Activity and Invest"></p>

| Today | Activity | Invest | Sort a payment |
|---|---|---|---|
| <picture><source media="(prefers-color-scheme: dark)" srcset="screenshots/today-dark.png"><img src="screenshots/today-light.png" alt="Today: daily allowance, budget pace and accounts" width="200"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="screenshots/activity-dark.png"><img src="screenshots/activity-light.png" alt="Activity: payments by day with categories" width="200"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="screenshots/invest-dark.png"><img src="screenshots/invest-light.png" alt="Invest: net worth, accounts and holdings" width="200"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="screenshots/sort-dark.png"><img src="screenshots/sort-light.png" alt="The app asks who a new payee is" width="200"></picture> |

## Features

- **Daily allowance** from a percentage of last month's income. The remainder goes to investments.
- **Automatic tracking** from bank SMS (iPhone Shortcut), statements, or entries you add.
- **Your mailbox, watched:** a Google Apps Script in your own Gmail sends mail from banks, card issuers, CDSL, NSDL, CAMS and KFintech to the app. Alerts are read like SMS. Statement PDFs are opened with the passwords you save (RC4 or AES), and a CAS is checked against your holdings by itself.
- **Auto-tagging** of Indian merchants. The app remembers your payees and asks about payments to friends.
- **Notes and #tags** on any payment. A tag adds up a trip or a project.
- **Coming up:** payments that repeat every month, credit card bills from statement SMS, and deposits about to mature. Each shows as paid, due or overdue, and your accounts show what is left after the payments due before your next income.
- **Investments** from Zerodha Kite, with live prices, and from a CDSL / NSDL CAS PDF. The import checks every holding in the statement against what the app already has.
- **Net worth** including FDs, PPF, EPF, NPS, gold, property and loans you enter, minus unpaid card bills.
- **Reminders** when a payment needs a category, your SIP account is low, or something is due tomorrow.
- **CSV export** of every transaction.

## Hisaabdaar and Fold

The closest app to this one is [Fold](https://fold.money/), a commercial Indian money app with a free plan and a paid one. It is polished, and it connects to your banks for you through the Account Aggregator network, which a self-hosted app can't join. Hisaabdaar takes a little setup instead (an SMS Shortcut, a Gmail script, statements), and in return:

- **It's open source** (MIT). You can read every line that handles your money, and change it.
- **You host it yourself**, on your own free Cloudflare account. There is no company in the middle, no subscription, and nothing to shut down.
- **Only your devices can read your data.** It is encrypted with your passphrase before it leaves your phone; the server stores ciphertext it can't open.

## Setup

Refer to the step-by-step [setup guide](SETUP.md).

## Budget rules

- Last month's main income sets this month's budget (income on day 1 to 5 counts for that month).
- You spend a percentage of it (30% by default), divided over the days left in the month.
- The rest, plus side income, goes to mutual funds, then stocks, then an emergency fund.
- Self-transfers, lending, refunds, investments and dividends are not spending.

## Banks

- **Tested with real messages:** ICICI and Standard Chartered.
- **Known by SMS sender ID:** approximately 45 other Indian banks, cards and wallets.
- **Unknown messages:** the app keeps them in Settings → Unrecognised messages.
- **To add a bank:** add a line to `BANKS` in `web/parse.js`. Add an example with fake data to `test/parse.test.mjs`. Run `npm test`.

## Data protection

- Your passphrase makes the encryption key (PBKDF2, AES-256-GCM). The key stays on your devices; your server sees only encrypted data.
- The app auto-locks, and can unlock with Face ID, Touch ID or Windows Hello.
- After 3 wrong passphrases, the device and the network address wait 15 minutes (then 30, 60 … up to one day).
- A **recovery phrase** of 14 random words lets you set a new passphrase if you forget yours. The app shows it when you create the vault; make a new one in Settings → Data & security → Recovery phrase.
- Without the passphrase and the recovery phrase, nobody can open your data. Write the recovery phrase on paper and keep it safe.

## Development

```sh
npm test        # all tests, no browser necessary
npm run dev     # local server at http://localhost:8787
```

| Folder | Contents |
|---|---|
| `web/` | The app: screens, parsers, budget calculations, encryption |
| `worker/` | The server and the database schema |
| `scripts/` | `npm run setup` |
| `tools/` | Standard Chartered PDF converter |
| `brand/` | Logo, wordmark, social preview and the [brand guide](brand/BRAND.md) |
| `test/` | Tests. `profile.mjs` is an example user setup. |

## Contributions

I maintain this repository for my own use. Unless I think a feature is worthwhile to have, I will likely not include it in this app. So if you want to modify it, fork the repository and make the changes in your fork.

## License

MIT. Refer to [LICENSE](LICENSE).
