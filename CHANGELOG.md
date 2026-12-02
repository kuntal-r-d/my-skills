# Changelog

All notable changes to the Stock Buddy Skills Suite will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.0] - 2026-07-19

### Added
- **Failure Test Reversal** strategy (`failure-test-reversal` skill, `failure_test_reversal` MCP tool): four-pillar rule-based reversal system — support/resistance levels from clustered swing pivots, failure-test (false breakout) trigger, RSI-divergence confirmation, and risk management with entry at trigger close, stop beyond the failure-test wick, 2R first target, opposite-level second target, and fixed-fractional position sizing.
- `FailureTestReversalAgent` in the momentum strategies coordinator; strategy included in `analyze_ticker` momentum consensus, ingest stage tracking, and the dashboard master-strategies panel (tab, per-pillar bars, trade-plan chips, English/Bengali intro).
- **Unified sized trade plans** (`momentum-shared/trade-plan.ts`): every momentum strategy (Minervini SEPA, CAN SLIM, Darvas Box, Livermore Pivot, Failure Test Reversal) now emits `key_metrics.trade_plan` with entry, stop-loss, targets, and share quantity sized from the portfolio account's capital and risk-per-trade percent (position capped at 20% of equity). Sell-direction plans are exit/avoid advisories — DSE permits no short selling.
- **Today's Setups screen** (dashboard `#setups`, `GET /api/setups`): actionable order tickets scanned from the latest analysis snapshots, ranked, with staleness flags and an actionable-buys-only filter.
- **Paper-trading journal** (`tracked_plans` table, `/api/journal*` endpoints, journal section on the Setups screen): track any setup, auto-evaluate outcomes against subsequent daily bars (conservative fills: stop before target, gaps charged against the trade), per-strategy win rate / average R / total R.
- **Backtest CLI** (`npm run backtest -- --symbol ACI[,X] [--strategy k] [--watchlist] [--json]`): walk-forward replay of strategy plans over historical OHLCV with the same fill model; reports trades, win %, avg R, total R per strategy.
- **Briefing alerts**: daily briefing gains "Strategy trade setups" and "Paper-trading journal alerts" sections (fresh actionable buys; fills/stops/targets from the journal).

### Fixed
- **OHLCV trade_date corruption**: 82,988 rows stored JSON-quoted ISO datetimes (`"2026-01-05T00:00:00.000Z"`) in `trade_date`, breaking lexicographic date ordering and duplicating 10,275 ticker-days against clean rows. Data normalized in place (backup kept at `data/stockbuddy.sqlite.bak-2026-07-19-datefix`); `upsertOhlcvBatch` now normalizes dates at the chokepoint so scrapers cannot re-corrupt the table. Analysis snapshots created before this fix were computed on scrambled history — re-run analyses.
- Trade-plan fill model: reversal entries (failure-test) use limit semantics (fill on touch, better price on gap-downs); breakout entries cap the chase at 5% above the planned entry instead of chasing runaway gap-ups. Corrupt bars (zero/negative prices) can no longer fill or stop simulated trades.

## [2.0.0] - 2026-06-24

### Changed
- **BREAKING:** Migrated entire codebase from Python to TypeScript (Node.js 20+)
- MCP server now runs natively via `@modelcontextprotocol/sdk` (no Python subprocess)
- Skills compiled to Node.js CLIs in `skills/*/scripts/*.js`
- Monorepo layout under `packages/` (`core`, `skills`, `mcp-server`, `data-adapter`, `agents`, `prediction`, `ui`, `scraper`)
- CI/CD updated to Node.js matrix; Docker base image is `node:20-slim`
- In-process skill dispatch replaces subprocess dispatch (supersedes ADR-002)

### Removed
- Python runtime requirement
- Duplicated `indicators.py` copies across skills (consolidated in `@stock-buddy/core`)
- Legacy Python modules (`mcp-server/`, `data_adapter/`, `agents/`, `scraper/`, `prediction/`, `ui/`)

## [1.1.0] - 2024-06-21

### Added
- Complete RCF Build Sequence implementation (21/21 FBS entries)
- Multi-agent system with specialized agents:
  - MomentumAgent for momentum trading analysis
  - InvestmentAgent for value investing evaluation
  - BusinessAgent for business health assessment
  - AgentCoordinator for multi-agent synthesis
- Enhanced data adapter layer:
  - FileProvider with JSON fixtures support
  - DSEProvider stub for future live data
  - MockProvider for testing
  - In-memory caching with TTL support
  - Token bucket rate limiting
- Interactive UI components:
  - HTML checklist generator for momentum screening
  - Investment grade visualization
  - Interactive explanations for all criteria
- Price prediction engine:
  - Support and resistance level calculation
  - Buy zone identification
  - Sell target recommendations
  - Stop loss calculations
  - Technical and fundamental price targets
- DSE market localization:
  - Circuit breaker adaptations
  - Sector-specific P/E benchmarks
  - Bengali translations for key terms
  - DSE-specific market metrics
- Production-ready infrastructure:
  - Docker containerization with multi-stage build
  - GitHub Actions CI/CD pipeline
  - NPM package distribution
  - Comprehensive test coverage
  - Security scanning and dependency management

### Changed
- Enhanced MCP server with HTTP transport option
- Improved skill execution with async support
- Updated documentation with deployment guide

### Fixed
- Rate limiting for data provider access
- Cache invalidation for stale data
- Error handling in agent coordination

## [1.0.0] - 2024-06-20

### Added
- Initial release of Stock Buddy Skills Suite
- 14 specialized analysis skills for DSE stocks
- MCP server with stdio and HTTP transports
- Data adapter layer with pluggable providers
- Multi-agent system for coordinated analysis
- Interactive HTML checklists for momentum and investment criteria
- Price prediction engine with technical and fundamental targets
- DSE market localization with sector benchmarks
- CI/CD pipeline with GitHub Actions
- Docker packaging and deployment
- Comprehensive test infrastructure
- Full documentation suite

### Features
- **Core Skills**: All 14 analysis skills operational
- **Data Layer**: FileProvider, DSEProvider (stub), MockProvider
- **Caching**: In-memory cache with TTL support
- **Rate Limiting**: Token bucket algorithm
- **Agents**: MomentumAgent, InvestmentAgent, BusinessAgent
- **UI**: Interactive checklists with explanations
- **Predictions**: Buy zones, sell targets, stop loss calculations
- **Localization**: DSE circuit breakers, sector P/E benchmarks

### Security
- Educational disclaimers on all outputs
- No hardcoded credentials
- Rate limiting on data access
- Container runs as non-root user
- Dependency scanning enabled

## [0.9.0] - 2024-06-19 (Pre-release)

### Added
- Core skill implementations
- Basic MCP server
- Initial test framework

## [0.1.0] - 2024-06-15 (Alpha)

### Added
- Project structure
- RCF documentation
- Initial skill templates