import axios, { AxiosInstance, AxiosError } from 'axios';
import { CONFIG, debug } from './config.js';

class RetryError extends Error {}

// Only expose fixed labels and HTTP status. Axios errors can contain credentials.
export function workLookupFailure(id: string, reason: unknown) {
  const cause = reason instanceof RetryError ? reason.cause : reason;
  const failure = cause as (AxiosError & { isRateLimitExhausted?: boolean }) | null;
  const status = failure?.isRateLimitExhausted ? 429 : failure?.response?.status;

  if (status === 400) return { id, error: 'Invalid ID', status };
  if (status === 404) return { id, error: 'Not found', status };
  if (status === 429) return { id, error: 'Rate limited', status };
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600) {
    return { id, error: status >= 500 ? 'Upstream error' : 'Lookup failed', status };
  }
  if (failure?.request || ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND',
      'EAI_AGAIN', 'ECONNREFUSED', 'ERR_NETWORK'].includes(failure?.code ?? '')) {
    return { id, error: 'Network error' };
  }
  return { id, error: 'Lookup failed' };
}

export interface OpenAlexConfig {
  email?: string;
  apiKey?: string;
  baseUrl?: string;
  enableCache?: boolean;
}

export interface FilterOptions {
  [key: string]: string | number | boolean;
}

// This internal marker is resolved to source IDs before it reaches OpenAlex.
export const VENUE_NAME_FILTER = 'primary_location.source.display_name.search';
const SOURCE_ID_FILTER = 'primary_location.source.id';
const MAX_SOURCES_PER_NAME = 10;

export function matchSourceIds(name: string, sources: any[]): string[] {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return [];
  const titles = (s: any): string[] =>
    [s?.display_name, s?.abbreviated_title, ...(Array.isArray(s?.alternate_titles) ? s.alternate_titles : [])]
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.trim().toLowerCase());
  const valid = sources.filter((s) => typeof s?.id === 'string' && /^S\d+$/.test(s.id.split('/').pop()));
  const ids = (matches: any[]) => matches.map((s) => s.id.split('/').pop() as string);
  const exact = valid.filter((s) => titles(s).includes(wanted));
  if (exact.length) return ids(exact);
  return ids(valid.filter((s) => titles(s).some((t) => t.includes(wanted))).slice(0, MAX_SOURCES_PER_NAME));
}

// OpenAlex filters works and authors by institution ID only, so these name filters are resolved the same way.
const INSTITUTION_FILTERS: Record<string, { name: string; id: string }> = {
  works: { name: 'authorships.institutions.display_name', id: 'authorships.institutions.id' },
  authors: { name: 'institutions.display_name', id: 'last_known_institutions.id' },
};

/** All institutions with this exact name, or else the best match with this exact acronym or alternative name. */
export function matchInstitutionIds(name: string, institutions: any[], exactOnly = false): string[] {
  const wanted = name.trim().toLowerCase();
  const has = (titles: any[]) => titles.some((t) => typeof t === 'string' && t.trim().toLowerCase() === wanted);
  const exact = institutions.filter((i) => has([i.display_name]));
  const matches = exact.length || exactOnly ? exact : institutions
    .filter((i) => has([...(i.display_name_acronyms ?? []), ...(i.display_name_alternatives ?? [])])).slice(0, 1);
  return matches.map((i) => i.id.split('/').pop());
}

/**
 * Extract the bare W-ID from an OpenAlex work identifier or response ID.
 */
export function extractOpenAlexWorkId(id: unknown): string {
  if (typeof id !== 'string') {
    throw new Error('OpenAlex work response did not include an id');
  }

  const trimmed = id.trim().replace(/\/+$/, '');
  const workId = trimmed.split('/').pop();
  if (!workId || !/^W\d+$/.test(workId)) {
    throw new Error(`Invalid OpenAlex work ID: ${id}`);
  }

  return workId;
}

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

class SimpleCache<T> {
  private cache: Map<string, CacheEntry<T>>;
  private maxSize: number;
  private ttl: number;

  constructor(maxSize: number, ttl: number) {
    this.cache = new Map();
    this.maxSize = maxSize;
    this.ttl = ttl;
  }

  get(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;

    if (Date.now() - entry.timestamp > this.ttl) {
      this.cache.delete(key);
      return null;
    }

    return entry.data;
  }

  set(key: string, value: T): void {
    if (this.cache.size >= this.maxSize) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey) {
        this.cache.delete(firstKey);
      }
    }
    this.cache.set(key, { data: value, timestamp: Date.now() });
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

export interface SearchOptions {
  search?: string;
  filter?: FilterOptions;
  sort?: string;
  page?: number;
  perPage?: number;
  select?: string[];
  groupBy?: string;
  sample?: number;
}

export interface OpenAlexResponse<T> {
  meta: {
    count: number;
    db_response_time_ms: number;
    page: number;
    per_page: number;
  };
  results: T[];
  group_by?: any[];
}

export class OpenAlexClient {
  private client: AxiosInstance;
  private email?: string;
  private apiKey?: string;
  private cache: SimpleCache<any>;
  private enableCache: boolean;

  constructor(config: OpenAlexConfig = {}) {
    this.email = config.email || process.env.OPENALEX_EMAIL;
    this.apiKey = config.apiKey || process.env.OPENALEX_API_KEY;
    this.enableCache = config.enableCache ?? true;

    const baseUrl = config.baseUrl || CONFIG.API.BASE_URL;

    this.client = axios.create({
      baseURL: baseUrl,
      timeout: CONFIG.API.TIMEOUT,
      headers: {
        'User-Agent': this.email
          ? `OpenAlexMCP/1.0 (mailto:${this.email})`
          : 'OpenAlexMCP/1.0',
      },
    });

    this.cache = new SimpleCache<any>(CONFIG.CACHE.MAX_SIZE, CONFIG.CACHE.TTL_MS);

    // Add response interceptor for 429 rate-limit handling with bounded retry
    this.client.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        if (error.response?.status === 429 && error.config) {
          const config = error.config as any;
          config._429RetryCount = (config._429RetryCount || 0) + 1;
          if (config._429RetryCount > CONFIG.API.RETRY.MAX_429_RETRIES) {
            const err = new Error('Rate limit exceeded after multiple retries. Please wait before making more requests.');
            (err as any).isRateLimitExhausted = true;
            throw err;
          }
          const retryAfter = parseInt(error.response.headers['retry-after'] || '5', 10);
          const delayMs = Math.min(retryAfter * 1000, CONFIG.API.RETRY.MAX_DELAY_MS);
          debug(`429 rate limited (attempt ${config._429RetryCount}/${CONFIG.API.RETRY.MAX_429_RETRIES}) — sleeping ${delayMs}ms`);
          await this.sleep(delayMs);
          return this.client.request(config);
        }
        throw error;
      }
    );
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private async retryWithBackoff<T>(
    fn: () => Promise<T>,
    context: string
  ): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < CONFIG.API.RETRY.MAX_RETRIES; attempt++) {
      try {
        return await fn();
      } catch (error: any) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Don't retry rate-limit exhaustion (already retried by the 429 interceptor)
        if (error?.isRateLimitExhausted) {
          throw lastError;
        }

        // Don't retry non-retryable client errors (4xx except 429, which the interceptor handles)
        const status = error?.response?.status;
        if (status && status >= 400 && status < 500 && status !== 429) {
          throw lastError;
        }

        if (attempt < CONFIG.API.RETRY.MAX_RETRIES - 1) {
          const delay = Math.min(
            CONFIG.API.RETRY.INITIAL_DELAY_MS * Math.pow(CONFIG.API.RETRY.BACKOFF_FACTOR, attempt),
            CONFIG.API.RETRY.MAX_DELAY_MS
          );
          debug(`${context}: Attempt ${attempt + 1} failed, retrying in ${delay}ms...`);
          await this.sleep(delay);
        }
      }
    }

    throw new RetryError(`${context}: Failed after ${CONFIG.API.RETRY.MAX_RETRIES} attempts. Last error: ${lastError?.message}`, { cause: lastError });
  }

  clearCache(): void {
    this.cache.clear();
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  /**
   * Build query parameters from search options
   */
  private buildQueryParams(options: SearchOptions = {}): Record<string, string> {
    const params: Record<string, string> = {};

    if (this.email && !this.apiKey) {
      params.mailto = this.email;
    }
    if (this.apiKey) {
      params.api_key = this.apiKey;
    }

    if (options.search) {
      params.search = options.search;
    }

    if (options.filter) {
      const filters: string[] = [];
      for (const [key, value] of Object.entries(options.filter)) {
        filters.push(`${key}:${value}`);
      }
      if (filters.length > 0) {
        params.filter = filters.join(',');
      }
    }

    if (options.sort) {
      // "relevance_score" without a suffix causes 400 errors from OpenAlex
      // (only :desc is valid for relevance_score). Default to :desc when omitted.
      const sort = options.sort;
      params.sort = sort.includes(':') ? sort : `${sort}:desc`;
    }

    if (options.page) {
      params.page = options.page.toString();
    }

    if (options.perPage) {
      params.per_page = options.perPage.toString();
    }

    if (options.select && options.select.length > 0) {
      params.select = options.select.join(',');
    }

    if (options.groupBy) {
      params.group_by = options.groupBy;
    }

    if (options.sample) {
      params.sample = options.sample.toString();
    }

    return params;
  }

  /**
   * Normalize an entity ID for use in API requests.
   * - Bare DOIs (e.g. "10.1234/foo") are prefixed with "doi:" so the slash
   *   is not misinterpreted as a path separator.
   * - Full URLs (e.g. "https://doi.org/...") are percent-encoded so axios
   *   does not treat them as absolute URLs.
   * - OpenAlex IDs (e.g. "W2741809807") and prefixed IDs (e.g. "doi:...")
   *   are returned as-is.
   */
  private normalizeId(id: string): string {
    // Bare DOI: starts with "10." and contains a slash
    if (/^10\.\d{4,9}\//.test(id)) {
      return `doi:${id}`;
    }
    // Full URL: encode so axios keeps it as a path segment, not an absolute URL
    if (/^https?:\/\//i.test(id)) {
      return encodeURIComponent(id);
    }
    return id;
  }

  /**
   * Get a single entity by ID
   */
  async getEntity(entityType: string, id: string): Promise<any> {
    const cacheKey = `${entityType}/${id}`;

    if (this.enableCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return cached;
      }
    }

    const normalizedId = this.normalizeId(id);
    const result = await this.retryWithBackoff(async () => {
      const params: Record<string, string> = {};
      if (this.email && !this.apiKey) params.mailto = this.email;
      if (this.apiKey) params.api_key = this.apiKey;

      const response = await this.client.get(`/${entityType}/${normalizedId}`, { params });
      return response.data;
    }, `getEntity(${entityType}, ${id})`);

    if (this.enableCache) {
      this.cache.set(cacheKey, result);
    }

    return result;
  }

  /**
   * Search/list entities with filters
   */
  async searchEntities<T = any>(
    entityType: string,
    options: SearchOptions = {}
  ): Promise<OpenAlexResponse<T>> {
    if (entityType === 'works' && options.filter && options.filter[VENUE_NAME_FILTER] !== undefined) {
      options = await this.resolveVenueNames(options);
    }
    const institution = INSTITUTION_FILTERS[entityType];
    if (institution && options.filter?.[institution.name] !== undefined) {
      options = await this.resolveInstitutionNames(options, institution);
    }
    const params = this.buildQueryParams(options);
    const cacheKey = `${entityType}?${JSON.stringify(params)}`;

    if (this.enableCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return cached;
      }
    }

    const result = await this.retryWithBackoff(async () => {
      debug('searchEntities', entityType, JSON.stringify(params));
      const response = await this.client.get(`/${entityType}`, { params });
      return response.data;
    }, `searchEntities(${entityType})`);

    if (this.enableCache) {
      this.cache.set(cacheKey, result);
    }

    return result;
  }

  private async resolveVenueNames(options: SearchOptions): Promise<SearchOptions> {
    const filter: FilterOptions = { ...options.filter };
    const names = String(filter[VENUE_NAME_FILTER]).split('|').map((n) => n.trim()).filter(Boolean);
    delete filter[VENUE_NAME_FILTER];
    if (filter[SOURCE_ID_FILTER] === undefined) {
      if (!names.length) throw new Error('Venue name must not be blank.');
      const ids: string[] = [];
      for (const name of names) {
        const page = await this.searchEntities('sources', {
          search: name,
          perPage: MAX_SOURCES_PER_NAME,
          select: ['id', 'display_name', 'abbreviated_title', 'alternate_titles'],
        });
        const matched = matchSourceIds(name, page.results ?? []);
        if (!matched.length) {
          throw new Error(`No OpenAlex source matches the venue name "${name}". Pass an ISSN or source ID instead.`);
        }
        ids.push(...matched);
      }
      filter[SOURCE_ID_FILTER] = [...new Set(ids)].join('|');
    }
    return { ...options, filter };
  }

  private async resolveInstitutionNames(options: SearchOptions, key: { name: string; id: string }): Promise<SearchOptions> {
    const filter: FilterOptions = { ...options.filter };
    const values = String(filter[key.name]).replace(/"/g, '').split('|').map((n) => n.trim()).filter(Boolean);
    delete filter[key.name];
    if (!values.length) throw new Error('Institution name must not be blank.');

    const idOf = (value: string) => value.match(/^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:institutions\/)?)?(I\d+)\/?$/i)?.[1].toUpperCase();
    const names = values.filter((v) => !idOf(v));
    const select = ['id', 'display_name', 'display_name_acronyms', 'display_name_alternatives'];
    // One request finds all exact names. Quotes keep spaces and commas inside a name.
    const exact = names.length ? (await this.searchEntities('institutions', {
      filter: { display_name: names.map((n) => `"${n}"`).join('|') },
      perPage: 100,
      select,
    })).results : [];
    const ids: string[] = [];
    for (const value of values) {
      const id = idOf(value);
      // An acronym in the batch may belong to another requested name, so only exact names count here.
      let matched = id ? [id] : matchInstitutionIds(value, exact, true);
      if (!matched.length) {
        const page = await this.searchEntities('institutions', { search: value, perPage: 10, select });
        matched = matchInstitutionIds(value, page.results);
      }
      if (!matched.length) {
        throw new Error(`No OpenAlex institution matches the institution name "${value}". Use search_institutions to find its exact name.`);
      }
      ids.push(...matched);
    }
    filter[key.id] = [...new Set(ids)].join('|');
    return { ...options, filter };
  }

  /**
   * Get autocomplete suggestions
   */
  async autocomplete(entityType: string, query: string): Promise<any> {
    const cacheKey = `autocomplete/${entityType}?q=${query}`;

    if (this.enableCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return cached;
      }
    }

    const result = await this.retryWithBackoff(async () => {
      const params: Record<string, string> = { q: query };
      if (this.email && !this.apiKey) params.mailto = this.email;
      if (this.apiKey) params.api_key = this.apiKey;

      const response = await this.client.get(`/autocomplete/${entityType}`, { params });
      return response.data;
    }, `autocomplete(${entityType}, ${query})`);

    if (this.enableCache) {
      this.cache.set(cacheKey, result);
    }

    return result;
  }

  /**
   * Get random sample of entities
   */
  async randomSample<T = any>(
    entityType: string,
    count: number,
    filter?: FilterOptions
  ): Promise<OpenAlexResponse<T>> {
    return this.searchEntities<T>(entityType, {
      sample: count,
      filter,
    });
  }

  /**
   * Get works with pagination
   */
  async getWorks(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('works', options);
  }

  /**
   * Get a single work by ID or DOI
   */
  async getWork(id: string): Promise<any> {
    return this.getEntity('works', id);
  }

  /**
   * Resolve a work identifier to the bare W-ID required by citation filters.
   */
  async getWorkId(id: string): Promise<string> {
    const candidate = id.trim().replace(/\/+$/, '').split('/').pop();
    if (candidate && /^W\d+$/.test(candidate)) {
      return candidate;
    }

    const work = await this.getWork(id);
    return extractOpenAlexWorkId(work?.id);
  }

  /**
   * Get authors
   */
  async getAuthors(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('authors', options);
  }

  /**
   * Get a single author
   */
  async getAuthor(id: string): Promise<any> {
    return this.getEntity('authors', id);
  }

  /**
   * Get sources (journals)
   */
  async getSources(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('sources', options);
  }

  /**
   * Get institutions
   */
  async getInstitutions(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('institutions', options);
  }

  /**
   * Get topics
   */
  async getTopics(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('topics', options);
  }

  /**
   * Get publishers
   */
  async getPublishers(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('publishers', options);
  }

  /**
   * Get funders
   */
  async getFunders(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('funders', options);
  }
}
