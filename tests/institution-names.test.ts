import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import { OpenAlexClient } from '../src/openalex-client.js';
import { buildFilter } from '../src/filter.js';
import { INSTITUTION_GROUPS, INSTITUTION_IDS, VENUE_PRESETS } from '../src/presets.js';

vi.mock('axios');
const STANFORD = { id: 'https://openalex.org/I1', display_name: 'Stanford University' };
const BERKELEY = { id: 'https://openalex.org/I2', display_name: 'University of California, Berkeley' };
const NAMESAKE = { id: 'https://openalex.org/I5', display_name: 'Stanford University' };
const MIT = { id: 'https://openalex.org/I3', display_name: 'Massachusetts Institute of Technology', display_name_acronyms: ['MIT'] };
const OTHER_MIT = { id: 'https://openalex.org/I4', display_name: 'Manukau Institute of Technology', display_name_acronyms: ['MIT'] };

function mockAxios(byName: any[], bySearch: Record<string, any[]> = {}) {
  const lookups: any[] = [];
  const worksParams: any[] = [];
  const authorsParams: any[] = [];
  const get = vi.fn((url: string, config: any) => {
    const results = config.params.search ? bySearch[config.params.search] ?? [] : byName;
    if (url === '/institutions') lookups.push(config.params);
    else if (url === '/works') worksParams.push(config.params);
    else if (url === '/authors') authorsParams.push(config.params);
    else return Promise.reject(new Error('unexpected ' + url));
    return Promise.resolve({ data: { meta: { count: 0 }, results: url === '/institutions' ? results : [] } });
  });
  vi.mocked(axios.create).mockReturnValue({ get, interceptors: { response: { use: vi.fn() } } } as any);
  return { lookups, worksParams, authorsParams };
}
const getWorks = (params: any) => new OpenAlexClient({ enableCache: false }).getWorks({ filter: buildFilter(params) });

describe('institution names', () => {
  beforeEach(() => vi.clearAllMocks());

  it('filters works by ID, with one lookup for several names and a quoted comma', async () => {
    const { lookups, worksParams } = mockAxios([BERKELEY, STANFORD]);
    await getWorks({ author_institution: 'stanford university|University of California, Berkeley', is_oa: true });
    expect(lookups).toHaveLength(1);
    expect(lookups[0].filter).toBe('display_name:"stanford university"|"University of California, Berkeley"');
    expect(worksParams[0].filter).toBe('is_oa:true,authorships.institutions.id:I1|I2');
  });

  it('keeps every institution that shares the exact name, and accepts an ID', async () => {
    const { lookups, worksParams } = mockAxios([STANFORD, NAMESAKE]);
    await getWorks({ author_institution: 'Stanford University|I97018004' });
    expect(lookups[0].filter).toBe('display_name:"Stanford University"');
    expect(worksParams[0].filter).toBe('authorships.institutions.id:I1|I5|I97018004');
  });

  it.each(['https://openalex.org/I97018004', 'https://openalex.org/institutions/I97018004/', 'i97018004'])('accepts the ID form %s without a lookup', async (id) => {
    const { lookups, worksParams } = mockAxios([]);
    await getWorks({ author_institution: id });
    expect(lookups).toHaveLength(0);
    expect(worksParams[0].filter).toBe('authorships.institutions.id:I97018004');
  });

  it('does not bind an acronym to another name of the same request', async () => {
    const { worksParams } = mockAxios([OTHER_MIT], { MIT: [MIT, OTHER_MIT] });
    await getWorks({ author_institution: 'Manukau Institute of Technology|MIT' });
    expect(worksParams[0].filter).toBe('authorships.institutions.id:I4|I3');
  });

  it('filters authors by their last known institution', async () => {
    const { authorsParams } = mockAxios([STANFORD]);
    await new OpenAlexClient({ enableCache: false }).getAuthors({ filter: buildFilter({ institution: 'Stanford University' }) });
    expect(authorsParams[0].filter).toBe('last_known_institutions.id:I1');
  });

  it('searches for an acronym and takes the best match', async () => {
    const { worksParams } = mockAxios([], { MIT: [MIT, OTHER_MIT] });
    await getWorks({ author_institution: 'MIT' });
    expect(worksParams[0].filter).toBe('authorships.institutions.id:I3');
  });

  it.each(['Stanford', ' | '])('rejects an unmatched or blank name without a works request: %s', async (name) => {
    const { worksParams } = mockAxios([], { Stanford: [STANFORD] });
    await expect(getWorks({ author_institution: name })).rejects.toThrow(/institution name/i);
    expect(worksParams).toHaveLength(0);
  });
});

describe('presets', () => {
  it('has an ID for every institution in every group and uses it without a lookup', async () => {
    for (const group of Object.values(INSTITUTION_GROUPS)) {
      for (const name of group.institutions) expect(INSTITUTION_IDS[name], name).toMatch(/^I\d+(\|I\d+)*$/);
    }
    const { lookups, worksParams } = mockAxios([]);
    await getWorks({ institution_group: 'harvard_stanford_mit' });
    expect(lookups).toHaveLength(0);
    expect(worksParams[0].filter).toBe('authorships.institutions.id:I136199984|I97018004|I63966007');
  });

  it.each(['ivy', 'constructor'])('rejects an unknown group instead of dropping the filter: %s', (key) => {
    expect(() => buildFilter({ institution_group: key, author_institution: 'MIT' })).toThrow(/Unknown institution_group .*ivy_league/);
  });

  it('identifies the conferences of both conference presets by source ID', () => {
    for (const key of ['top_ai_conferences', 'top_cs_conferences']) {
      const ids = VENUE_PRESETS[key].source_ids!;
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) expect(id).toMatch(/^S\d+$/);
    }
    expect(VENUE_PRESETS['top_ai_conferences'].source_ids).toHaveLength(13);
    expect(VENUE_PRESETS['top_cs_conferences'].source_ids).toHaveLength(9);
  });
});
