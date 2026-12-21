# Investment Buddy Skills Suite

> The product is now called Investment Buddy. Its technical names are unchanged for now: the npm scope `@stock-buddy/*`, the MCP server `stock-buddy`, the `STOCK_BUDDY_*` environment variables, the `com.stockbuddy.*` LaunchAgents, the repository and the dashboard port.

> Investment Buddy's own finance data (the `/investments` page) is kept in Google Drive, in a folder named `Investment Buddy`, reached through connector-mcp on `127.0.0.1:9903`. Each device writes only its own immutable event files there and merges every device's files on read. Local state, all ignored by git: `finance.config.json` (this device's id, backend, Drive folder id, pacing) and `.finance-cache/` (downloaded segments, merged state, and the outbox of changes waiting to sync). `IBUD_FINANCE_HOME` moves both; `CONNECTOR_MCP_TOKEN` supplies the connector token, else it is read from the macOS keychain. No finance data is ever stored in the market database or committed.

> The dashboard never waits for Drive: every money page answers from the local cache and the outbox, and a save returns at once. Drive is brought up to date in the background, one refresh at a time: when the dashboard starts, every 5 minutes, a few seconds after a write (writes close together are uploaded as one file), and from "Refresh from Drive" on any money page, which also shows when the data was last synced or that it is offline and showing saved data. A routine refresh lists only this month's and last month's files, using folder ids it keeps in `.finance-cache/index.json`; "Full refresh" walks every folder, and a routine refresh does so by itself at most once a day. Within the shared connector budget the refresh goes before the Gmail sync, which leaves 3 calls of every minute free for it (`pacing.reservedForHigh` in `finance.config.json`).

> Bank alert emails (BRAC Bank Astha and debit card, Standard Chartered account and card alerts and card payment confirmations, Mutual Trust Bank account and card, City Bank Citytouch and account alerts, Eastern Bank card) and Universal Pension receipts become transactions through the `/review` page: "Sync from Gmail" reads them through connector-mcp's read-only `search_mail`, and each row waits for review until you accept or skip it. The same job runs from the terminal with `npm run finance:sync-alerts -w @stock-buddy/finance -- [--since YYYY-MM-DD]`. Only the parsed fields and the Gmail message id are stored, never an email body; code, PIN, verification and promotional mails are skipped on their subject.
>
> Universal Pension receipts (from the National Pension Authority, in Bengali) are transfers from the account that pays the pension into a "Universal Pension" investment account, made on the first accept. That paying account is a setting kept in the finance data itself, so every device sees the same one; until it is set, each receipt asks for it on `/review`, and choosing it there saves it. A value left in an older `finance.config.json` is moved into the finance data once when the dashboard starts and then removed from the file. A receipt or alert that matches a transaction you entered by hand (same date and amount) offers "Link to existing", which marks the alert as booked by that transaction and books nothing new. A Standard Chartered card payment shows up twice (the payment confirmation and the account debit alert): when exactly one debit alert has the same account, amount and day, the two become one row, a transfer from the account to the card that keeps both Gmail message ids; otherwise the two rows are paired on `/review` so you keep one. An ATM or cash withdrawal by debit card is suggested the expense category "Cash", made on the first accept that uses it; if you rename or delete it, it is not made again and the suggestion is left empty.

> Any past period can be read again with "Fetch a period" on `/review` (From and To, quick picks, the senders you tick, optionally bringing back rows you skipped or deleted), or `npm run finance:sync-alerts -w @stock-buddy/finance -- --from YYYY-MM-DD [--to YYYY-MM-DD] [--sender <id>]... [--include-skipped]`. It shows the number of 7-day windows and a rough time first, can be cancelled between windows, counts messages it already has, and never moves the regular sync's place back. Every money record (transaction, transfer, account, category, rule, holding with its deposits, payouts and valuations, review row) can be added, edited inline or in a drawer, bulk edited, deleted and undone within 10 seconds, restored from "Recently deleted", and shows its own history; all of it is stored as finance store events, so undo and restore are new events, never rewrites.

A comprehensive suite of AI-powered stock analysis tools for the Dhaka Stock Exchange (DSE), built on the MCP (Model Context Protocol) framework.

## 🚀 Quick Start

### Using npx (Node.js)
```bash
npx @stock-buddy/mcp-server
```

### Using Docker
```bash
docker-compose up -d
```

### Manual Installation
```bash
# Clone the repository
git clone https://github.com/kuntal-r-d/my-skills.git
cd my-skills

# Install Node.js dependencies and build
npm ci
npm run build
npm run build:skills-cli

# Restore shared market-data SQLite from data/stockbuddy.sqlite.gz
# (live DB files are gitignored — other machines need this step)
cp .env.example .env   # DATABASE_URL=file:data/stockbuddy.sqlite
npm run db:restore-snapshot

# Run the server (stdio)
npm start
# or: npx stock-buddy-mcp
```

### Database on a new machine

Live SQLite (`data/stockbuddy.sqlite`) is **not** in git. The portable snapshot is `data/stockbuddy.sqlite.gz`.

```bash
# from repo root — removes local DB, unpacks .gz, runs migrations
npm run db:restore-snapshot
```

Equivalent manual steps:

```bash
rm -f data/stockbuddy.sqlite data/stockbuddy.sqlite-* data/stockbuddy.export.sqlite
gunzip -k data/stockbuddy.sqlite.gz
npm run db:migrate
```

To refresh the snapshot for others (on a machine with up-to-date data):

```bash
gzip -c data/stockbuddy.sqlite > data/stockbuddy.sqlite.gz
git add data/stockbuddy.sqlite.gz
git commit -m "chore: refresh shared SQLite market-data snapshot"
git push
```

## 📦 Features

### 14 Specialized Analysis Skills

1. **daily-briefing** - Pre-market briefing with portfolio alerts
2. **financial-terms-educator** - Educational explanations of financial concepts
3. **fundamental-analysis** - Company financial evaluation
4. **macro-regime** - Economic environment assessment
5. **momentum-screen** - 25-point momentum checklist
6. **pattern-miner** - Price pattern recognition
7. **risk-manager** - Portfolio risk assessment
8. **sentiment-news** - Market sentiment analysis
9. **signal-synthesizer** - Multi-signal aggregation
10. **smart-money-flow** - Institutional flow tracking
11. **stock-screener** - Market-wide screening
12. **technical-analysis** - Technical indicators
13. **ticker-dossier** - Comprehensive stock profiles
14. **value-investment-checklist** - 30-point value criteria

### Composite Tools

- **analyze_ticker** - Full pipeline analysis for a single stock
- **screen_market** - Market-wide screening and ranking

## 🛠️ Architecture

### Technology Stack
- **Skills**: TypeScript (compiled Node.js CLIs)
- **MCP Server**: TypeScript with `@modelcontextprotocol/sdk`
- **Transports**: stdio (default) and HTTP
- **Data**: Pluggable data adapter with caching (`@stock-buddy/data-adapter`)

### Project Structure
```
stock-buddy/
├── packages/              # TypeScript monorepo
│   ├── core/              # Shared types, indicators, DSE config
│   ├── skills/            # All 14 skill implementations
│   ├── mcp-server/        # MCP server
│   ├── data-adapter/      # Data provider abstraction
│   ├── agents/            # Multi-agent orchestration
│   ├── prediction/        # Price target engine
│   ├── ui/                # HTML checklist generator
│   └── scraper/           # DSE data fetchers
├── skills/                # SKILL.md + compiled CLI scripts
├── tests/                 # Vitest integration tests
└── docs/                  # Documentation
```

## 🔧 Configuration

### Claude Desktop

Add to your Claude Desktop configuration:

```json
{
  "mcpServers": {
    "stock-buddy": {
      "command": "python3",
      "args": ["-m", "stock_buddy_mcp.server"],
      "cwd": "/path/to/stock-buddy/mcp-server"
    }
  }
}
```

### Environment Variables

- `STOCK_BUDDY_HTTP=1` - Enable HTTP transport
- `STOCK_BUDDY_PORT=8080` - HTTP port (default: 8080)
- `STOCK_BUDDY_SKILLS_DIR` - Path to skills directory

## 📊 Data Providers

The system uses a pluggable data adapter architecture:

- **FileProvider** - Reads from JSON fixtures (development)
- **DSEProvider** - Real DSE data (production, stub)
- **MockProvider** - Predictable test data

All providers support caching and rate limiting.

## 🧪 Testing

Run the test suite:

```bash
# Unit tests
python -m pytest tests/

# Test individual skills
python skills/momentum-screen/scripts/screen.py --input fixtures/sample.json

# Test data adapter
python test_data_adapter.py
```

## 🚢 Deployment

### Docker

```bash
# Build image
docker build -f mcp-server/Dockerfile -t stock-buddy-mcp .

# Run container
docker run -p 8080:8080 stock-buddy-mcp
```

### Docker Compose

```bash
docker-compose up -d
```

## 📝 Development

### Adding a New Skill

1. Create skill directory: `skills/your-skill/`
2. Add `SKILL.md` with metadata
3. Implement logic in `scripts/`
4. Add to registry in `mcp-server/stock_buddy_mcp/registry.py`

### Running Locally

```bash
# Install in development mode
pip install -e mcp-server/

# Run with stdio transport
python -m stock_buddy_mcp.server

# Run with HTTP transport
STOCK_BUDDY_HTTP=1 python -m stock_buddy_mcp.server
```

## 🔒 Security

- All outputs include educational disclaimers
- No API keys or credentials in code
- Rate limiting on all data providers
- Docker runs as non-root user
- Regular dependency scanning via Dependabot

## 📄 License

MIT License - See LICENSE file for details.

## ⚠️ Disclaimer

**Educational analysis only. Not financial advice.**

This software provides educational analysis of publicly available market data. It does not constitute financial advice. Always consult qualified financial professionals before making investment decisions.

## 🤝 Contributing

Contributions are welcome! Please read our contributing guidelines and submit PRs to the `develop` branch.

## 📞 Support

- Issues: [GitHub Issues](https://github.com/kuntal-r-d/my-skills/issues)
- Documentation: [docs/](./docs/)

---

Built with ❤️ for the Dhaka Stock Exchange community