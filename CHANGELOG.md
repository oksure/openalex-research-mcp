# Changelog

All notable changes to the OpenAlex MCP Server will be documented in this file.

## [Unreleased]

### Fixed
- `batch_resolve_references` now reports missing works only on HTTP 404 and distinguishes invalid IDs, rate limits, upstream errors and network failures.
- **Institution filters** accept an ID in the form that `search_institutions` returns (`https://openalex.org/I97018004`), and lowercase IDs. Before, that form was looked up as a name and failed.
- In a list such as `Manukau Institute of Technology|MIT`, the acronym no longer resolves to the other name in the list.
- An unknown `institution_group` returns an error with the valid keys. Before, the filter was dropped without a message.

## [0.6.0] - 2026-12-22

### Added
- **`openalex experts <topic>`** in the bundled skill CLI: lists the leading authors on a topic, ranked by h-index. It resolves the topic to a `topics.id` instead of matching author names.

### Fixed
- **DOIs in citation tools**: `get_work_citations` and `get_citation_network` now resolve a DOI (or any other work ID) to the OpenAlex W-ID before they filter by it. Before, `get_work_citations` failed with a 400 error for a DOI.
- **ORCIDs in author tools**: `get_author_profile`, `get_author_works` and `get_author_collaborators` now accept a bare ORCID or an ORCID URL. (Thanks @6801318d8d, PR #14)
- **`get_author_collaborators` no longer lists the author as their own top collaborator** when `author_id` is a bare ID such as `A5012301204`.
- Venue-name filters (`venue_name`, `source_name`) now resolve source names to OpenAlex source IDs before searching works. Before, they failed with a 400 error. Blank or unmatched names return an error; use an ISSN or source ID when a name cannot be resolved.
- **Institution filters**: `author_institution` and `institution_group` on the works tools, and `institution` on `search_authors` and `search_authors_by_expertise`, failed with a 400 error because OpenAlex filters by institution ID, not by name. Names are now resolved to IDs first. An exact name, an acronym such as `MIT` or an ID such as `I97018004` works; an unmatched name returns an error. The author tools match the last known institution.
- **Conference presets**: `top_ai_conferences` and `top_cs_conferences` failed for the same kind of reason and now use OpenAlex source IDs. OpenAlex lists only a few papers under ECCV itself, so most ECCV papers are missing from the AI preset.
- **`search_authors_by_expertise` now finds topic experts, not name matches.** It passed the query to the authors `search=` param, which matches author *display names* — so "machine learning" returned authors named like the query (often 1-work accounts) instead of ML researchers. It now resolves the topic string to a `topics.id` and filters authors by it (sorted by h-index), returning actual field leaders (e.g. "CRISPR gene editing" → George Church, Rudolf Jaenisch). The resolved topic is echoed in `meta.resolved_topic` for transparency; falls back to name search if no topic matches.

### Changed
- **`get_related_works` now fetches in a single batched request** (`filter=ids.openalex:W1|W2|…`) instead of one `get_work` call per related ID (N+1 → 1). Original `related_works` ordering is preserved. Fewer round-trips, faster, and kinder to the rate limit.

## [0.5.0] - 2026-06-22

### Added
- **Claude Skill packaging** (`skill/`): the same OpenAlex access is now also shipped as a token-frugal Claude Skill — a `SKILL.md` plus a zero-dependency Python CLI (`skill/bin/openalex`) and reference docs (filter syntax, journal presets). It loads on demand and shells out to the CLI, costing nothing while idle. Use the MCP server in MCP clients (Claude Desktop, TypingMind); use the skill in coding agents with shell access. Reflects the broader shift from always-on MCP servers toward on-demand skills.
- **Universal input validation**: every argument-taking tool (30) now validates its input against a Zod schema before execution, via a central `TOOL_SCHEMAS` map. Previously only `search_works` was validated — the other 29 tools accepted unvalidated input and 11 had no schema at all. Invalid input (wrong types, missing required fields, bad enum values) now returns a clear `Validation error: …` message instead of a cryptic downstream API error or silent misbehavior.
- **`summarizeInstitution`**: `search_institutions` now returns compact summaries (id, name, ROR, country, type, h-index, i10-index, 2yr mean citedness, geo, top topics, associated institutions) instead of raw OpenAlex institution objects, which carried multi-KB `x_concepts` / `counts_by_year` / `international` payloads per result. Large reduction in response size for MCP clients.
- `health_check` now reports the server `version`.

### Fixed
- **`get_trending_topics` silently ignored its `min_works` parameter**: the documented threshold (default 100) was never applied — the tool returned the raw grouped response (including an empty `results: []`). It now filters topics by `min_works`, ranks by volume, trims to `per_page`, and returns a labeled `trending_topics` list with the time period and threshold echoed.
- **Server version drift**: the MCP server advertised a hardcoded `0.4.0` while `package.json` was `0.4.1`. The version is now read from `package.json` at runtime (`config.ts` `VERSION`) so it can never drift again; a regression test enforces the match.

### Changed
- **Cleaner grouped responses**: `analyze_topic_trends` returns a chronological `trend` array (`{year, works_count}`) plus `total_works`; `analyze_geographic_distribution` returns a `by_country` array (`{country_code, country, works_count}`) sorted by volume plus `total_works` — instead of the raw API response with an empty `results[]`.
- Completed the `search_by_topic` and `get_top_cited_works` validation schemas to include the institution/source filter parameters their handlers already supported.

### Tests
- 83 tests (up from 65): added `tests/version.test.ts`, `tests/tool-schemas.test.ts`, `tests/formatters.test.ts`.

## [0.4.1] - 2026-04-01

### Fixed
- **Quoted phrase search not working** (#6): Double quotes in search queries were lost in MCP JSON serialization, causing token-matched results (94K+) instead of phrase-matched results (6K). Added `exact_phrase` boolean parameter to all 16 search tools — when `true`, the server wraps the query in double quotes before sending to OpenAlex. Handles edge cases: already-quoted input, interior quotes, whitespace-only strings.

### Added
- **`search_field` parameter**: New enum parameter (`title`, `abstract`, `fulltext`) on 10 works-related tools. Restricts search to a specific field via OpenAlex's filter-based search (`title.search`, `abstract.search`, `fulltext.search`). Cannot be combined with `exact_phrase` (phrase search takes priority when both are set).
- **`src/search-helpers.ts`**: New module with `wrapPhraseSearch()` and `applySearchField()` helper functions.
- 22 new test cases (65 total) covering phrase wrapping, edge cases, field scoping, and conflict resolution.
- `npm test` now runs automatically before `npm publish` via `prepublishOnly` hook.

## [0.4.0] - 2026-03-09

### Added
- **`openalex-research-mcp setup`**: Interactive guided setup wizard that auto-detects the Claude Desktop config path, prompts for email and optional API key (hidden input), merges the MCP server entry without disturbing other servers, and runs a connectivity check. Supports `--print`, `--config-path`, `--email`, and `--api-key` flags for non-interactive/scripting use.

### Fixed
- **Sort parameter 400 errors**: Bare sort values (e.g. `relevance_score`, `cited_by_count`) now automatically get `:desc` appended, fixing HTTP 400 errors from the OpenAlex API. Existing suffixed values like `publication_year:asc` are passed through unchanged. (Thanks @RobertKoval, PR #3)
- **DOI / URL lookup 404 errors**: `get_work` (and any tool using `getEntity`) now normalises IDs before use: bare DOIs (e.g. `10.48550/arXiv.2403.13093`) are prefixed with `doi:`, and full URLs (e.g. `https://doi.org/…`) are percent-encoded so axios does not treat them as absolute URLs. (Thanks @RobertKoval, PR #4)

### Other
- Enabled vitest unit test suite (`npm test` now runs `vitest run`); added `include: ['tests/**/*.test.ts']` to vitest config to avoid picking up pre-compiled `.js` artifacts.
- Added unit test suites `tests/sort-fix.test.ts` and `tests/id-normalization.test.ts`.

## [0.3.0] - 2026-03-01

### Added

#### Credibility-Gated Journal & Conference Presets
- **`list_journal_presets`**: Lists all named journal/conference presets and institution group presets with descriptions and example usage
- **`search_in_journal_list`**: Search within a named preset list (UTD24, FT50, AJG 4*/4/3, top AI conferences, etc.) with optional institution filtering — the primary tool for top-journal research workflows
- Built-in venue presets: `utd24` (UT Dallas 24), `ft50` (Financial Times 50), `abs4star` (AJG/ABS 4*), `abs4`, `abs3`, `ms_misq_ops`, `top_ai_conferences`, `top_cs_conferences`, `nature_science`
- Built-in institution group presets: `harvard_stanford_mit`, `ivy_league`, `top_us`, `top_us_business`, `insead_london`, `top_global_business`, `top_china`
- `author_institution` filter parameter (pipe-separated OR) on `search_works`, `search_by_topic`, `search_in_journal_list`, `get_top_cited_works`
- `institution_group` preset parameter on same tools
- Venue filters on `search_works`: `source_name`, `source_id`, `source_issn`
- `min_citations` shorthand on `search_works` and `search_by_topic`

#### New Research Tools
- **`search_works_in_venue`**: Search within any specific venue by name, ISSN, or OpenAlex source ID
- **`get_top_venues_for_field`**: Ranked list of top journals/conferences in a field by h-index
- **`check_venue_quality`**: Inspect h-index, 2yr mean citedness, OA status of any venue
- **`get_author_profile`**: Comprehensive author profile with h-index, i10-index, top-cited works, recent works, and affiliation history
- **`search_authors_by_expertise`**: Find leading experts in a topic ranked by h-index
- **`find_review_articles`**: Find review papers and meta-analyses (high-value context citations)
- **`find_seminal_papers`**: Find foundational "must-cite" papers (high citations, published 5+ years ago)
- **`batch_resolve_references`**: Resolve up to 20 DOIs/IDs to full metadata in one call
- **`find_open_access_version`**: Find freely accessible versions of papers with PDF links

#### Improvements to Existing Tools
- **`search_authors`**: Now returns structured summaries with h-index, i10-index, 2yr mean citedness, and top topics (was returning a raw API dump); default sort is `cited_by_count:desc`
- **`search_sources`**: Now returns structured `summarizeSource` data sorted by h-index descending (was raw dump)
- **`summarizeWork`** (all search results): Now includes `fwci` (Field-Weighted Citation Impact), `source_id`, `source_issn_l`, `source_type`; abstract is properly reconstructed from the inverted index (was joining keys out of order)

### Fixed
- **`get_author_works` date filter**: Was incorrectly using `from_publication_date` filter (rejected by API); now uses the correct `publication_year` range format
- **Abstract reconstruction in search results**: Was joining the random keys of the inverted index instead of reconstructing the text word-by-word at correct positions

## [0.2.2] - 2026-02-14

### Changed
- **Switched CI to npm trusted publishing (OIDC)**: Removed token-based npm auth in favor of OpenID Connect provenance-based publishing
- **Upgraded CI to Node 22**

### Fixed
- **Gitignored `.claude/settings.local.json`**: Machine-specific settings no longer tracked in the repo

### Chores
- Updated GitHub repo description and added 14 topic tags for discoverability

## [0.1.1] - 2025-10-06

### Added
- **Full work details in `get_work` tool**: Now returns complete information including ALL authors (not just first 5), full abstract reconstruction, all topics, complete bibliographic data, funding/grants, keywords, and reference lists. Addresses the issue where important author positions (e.g., last author/PI, corresponding author) were missing from summarized results.
  - Authors include position indicators (first, middle, last), institutions, ORCID IDs, corresponding author flags
  - Full abstract reconstructed from OpenAlex inverted index
  - All topics (not just primary)
  - Funding and grant information
  - Complete keyword list
  - Use `get_work` when you need detailed information about a specific paper

### Changed
- **Response optimization strategy**: Implemented two-tier response system
  - List operations (`search_works`, `get_citations`, etc.) return summarized results (~1.7 KB per work)
  - Single work retrieval (`get_work`) returns complete details for comprehensive analysis
- **Improved `get_top_cited_works` tool**: Now automatically filters for papers with at least 50 citations by default. Added `min_citations` parameter (default: 50) for customization.
- **Reduced default page size from 25 to 10**: Prevents context overflow in MCP clients. Configurable via `MCP_DEFAULT_PAGE_SIZE` environment variable.
- **Updated MCP SDK from 1.0.4 to 1.19.1**: Major version update with bug fixes and improved compatibility with MCP clients.

### Fixed
- **Fixed missing author information**: `get_work` now returns all authors including last author (often PI) and corresponding authors
- **Fixed "Context length limit reached" errors** in MCP clients through response size optimization
- **Improved TypingMind compatibility** through MCP SDK update and response optimizations
- Fixed issue where `get_top_cited_works` could return papers with zero citations

## [1.0.0] - 2025-10-05

### Added

#### Core Infrastructure
- OpenAlex API client with rate limiting and error handling
- MCP server implementation with stdio transport
- Support for email-based polite pool access
- Optional API key support for premium users
- Comprehensive error handling and retry logic for 429 errors

#### Literature Search & Discovery (5 tools)
- `search_works` - Advanced search with Boolean operators, filters, and sorting
- `get_work` - Retrieve detailed metadata for specific works by ID/DOI
- `get_related_works` - Find similar papers based on citations and topics
- `search_by_topic` - Explore literature in specific research domains
- `autocomplete_search` - Fast typeahead search for all entity types

#### Citation Analysis (4 tools)
- `get_work_citations` - Forward citation analysis (papers that cite a work)
- `get_work_references` - Backward citation analysis (papers cited by a work)
- `get_citation_network` - Build complete citation networks for visualization
- `get_top_cited_works` - Find most influential papers by citation count

#### Author & Institution Analysis (4 tools)
- `search_authors` - Find researchers with publication and citation metrics
- `get_author_works` - Analyze author publication history over time
- `get_author_collaborators` - Map co-authorship networks and collaboration patterns
- `search_institutions` - Find and filter academic institutions by research output

#### Research Landscape & Trends (4 tools)
- `analyze_topic_trends` - Track publication trends and research evolution over time
- `compare_research_areas` - Compare publication activity across different fields
- `get_trending_topics` - Discover emerging research areas and hot topics
- `analyze_geographic_distribution` - Map global research activity by country

#### Entity Lookup (2 tools)
- `get_entity` - Get detailed information for any OpenAlex entity type
- `search_sources` - Find journals, conferences, and publication venues

#### Features
- Boolean search operators (AND, OR, NOT) support
- Advanced filtering with inequality operators (>, <) for numerical fields
- Flexible pagination (up to 200 results per page)
- Field selection to optimize response sizes
- Grouping and aggregation capabilities
- Support for all major identifier types (OpenAlex IDs, DOIs, ORCIDs)
- Sorting by relevance, citation count, publication year

#### Documentation
- Comprehensive README with installation and usage instructions
- QUICKSTART guide for rapid setup
- Example queries for common research tasks
- Claude Desktop configuration examples
- Environment variable documentation
- API rate limit information

#### Developer Experience
- TypeScript implementation with strict type checking
- Full type definitions for all API responses
- Source maps for debugging
- Development watch mode
- Clean project structure with separation of concerns

### Technical Details
- Access to 240+ million scholarly works via OpenAlex API
- 18 specialized tools optimized for literature review workflows
- Rate limiting: 100K requests/day, 10 requests/second
- Support for both personal and institutional use
- Zero authentication required for basic access
- Enhanced access with email (polite pool) or API key

### Use Cases Enabled
- Systematic literature reviews
- Citation network analysis
- Research trend tracking
- Author collaboration mapping
- Geographic research distribution analysis
- Institution benchmarking
- Finding research gaps
- Comparative field analysis
- Author profiling and productivity tracking
- Impact assessment

## [Unreleased]

### Planned Features
- Caching layer for frequently accessed entities
- Batch operations for analyzing multiple papers
- Export formats for citation managers (BibTeX)
- Enhanced network visualization data
- Custom aggregation queries
- Advanced topic modeling integration
- Co-citation analysis
- Research impact metrics calculation

---

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/)
