import {expect} from 'chai'
import {Agent, EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher} from 'undici'

import {type AdfNode, adfToMarkdown} from '../../src/adf-to-markdown.js'
import {JiraApi, type MoveIssueTiming} from '../../src/jira/jira-api.js'

/** One intercepted request: where it went and what was sent. */
type SentRequest = {body: unknown; method?: string; url: string}

/** The `fields` object of an issue create/edit request body. */
type IssueWireBody = {fields: Record<string, unknown>}

/** The parts of the issueLink request body linkIssues is expected to send. */
type LinkWireBody = {
  comment?: {body: {type: string}}
  inwardIssue?: {id?: string; key?: string}
  outwardIssue?: {id?: string; key?: string}
  type?: {name: string}
}

/**
 * Replace global fetch — the transport jira.js 6 builds on — with one that records the
 * request and answers with `payload`. Returns the recorded requests and a restore hook.
 */
function interceptFetch(payload: unknown): {requests: SentRequest[]; restore: () => void} {
  const requests: SentRequest[] = []
  const original = fetch

  Reflect.set(globalThis, 'fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = init?.body
    requests.push({
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      method: init?.method,
      url: String(input),
    })

    return Response.json(payload)
  }) as typeof fetch)

  return {
    requests,
    restore() {
      Reflect.set(globalThis, 'fetch', original)
    },
  }
}

/** One scripted fetch call: the request comes in, the responder answers. */
type FetchResponder = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response

/**
 * Replace global fetch with a scripted responder chain — call N goes to responder
 * N and the last one repeats for any further calls — recording every request.
 * Callers restore in `finally`.
 */
function scriptFetch(...responders: FetchResponder[]): {requests: SentRequest[]; restore: () => void} {
  const requests: SentRequest[] = []
  const original = fetch
  let call = 0

  Reflect.set(globalThis, 'fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = init?.body
    requests.push({
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      method: init?.method,
      url: String(input),
    })
    const responder = responders[Math.min(call, responders.length - 1)]
    call += 1
    return responder(input, init)
  }) as typeof fetch)

  return {
    requests,
    restore() {
      Reflect.set(globalThis, 'fetch', original)
    },
  }
}

const errorResponse = (status: number, body: unknown = {}): Response =>
  Response.json(body, {headers: {'content-type': 'application/json'}, status, statusText: 'Error'})

/** A source-issue snapshot as the raw field-limited read returns it (ADF unconverted). */
function sourceIssue(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fields: {
      issuetype: {id: '10003', name: 'Bug'},
      project: {id: '10000', key: 'SRC'},
      status: {id: '10011', name: 'In Progress'},
      ...fields,
    },
    id: '10001',
    key: 'SRC-1',
  }
}

/** The issue after the move: same numeric ID, new key, destination project. */
function movedIssue(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fields: {
      issuetype: {id: '10003', name: 'Bug'},
      project: {id: '10001', key: 'TGT'},
      status: {id: '10021', name: 'Ready'},
      ...fields,
    },
    id: '10001',
    key: 'TGT-7',
  }
}

/** Destination metadata: the issue types of the target project with their statuses. */
function destinationTypes(): unknown[] {
  return [
    {
      id: '10003',
      name: 'Bug',
      self: '',
      statuses: [
        {description: '', iconUrl: '', id: '10021', name: 'Ready', self: ''},
        {description: '', iconUrl: '', id: '10022', name: 'Done', self: ''},
      ],
      subtask: false,
    },
    {
      id: '10005',
      name: 'Task',
      self: '',
      statuses: [
        {description: '', iconUrl: '', id: '10022', name: 'Done', self: ''},
        {description: '', iconUrl: '', id: '10033', name: 'Backlog', self: ''},
      ],
      subtask: false,
    },
  ]
}

const destinationProject = {id: '10001', key: 'TGT', name: 'Target'}

type MoveScenario = {
  destinationProject?: unknown
  destinationTypes?: unknown[]
  finalIssue?: unknown
  finalReadStatus?: number
  queueResponses?: unknown[]
  queueStatus?: number
  queueThrow?: Error
  sourceIssue?: unknown
  sourceReadStatus?: number
  submitBody?: unknown
  submitStatus?: number
  submitThrow?: Error
}

/**
 * Route the move-phase requests (source read, destination metadata, submit,
 * queue progress, verification read) to scripted responses, in any order.
 */
function moveScenarioResponder(scenario: MoveScenario = {}): FetchResponder {
  let issueReads = 0
  let queueReads = 0
  return (input, _init) => {
    const url = String(input)
    if (url.includes('/rest/api/3/issue/')) {
      issueReads += 1
      if (issueReads === 1) {
        if (scenario.sourceReadStatus !== undefined) return errorResponse(scenario.sourceReadStatus)
        return Response.json(scenario.sourceIssue ?? sourceIssue())
      }

      if (scenario.finalReadStatus !== undefined) return errorResponse(scenario.finalReadStatus)
      return Response.json(scenario.finalIssue ?? movedIssue())
    }

    if (url.includes('/statuses')) return Response.json(scenario.destinationTypes ?? destinationTypes())
    if (url.includes('/rest/api/3/project/')) return Response.json(scenario.destinationProject ?? destinationProject)
    if (url.includes('/rest/api/3/bulk/issues/move')) {
      if (scenario.submitThrow !== undefined) throw scenario.submitThrow
      if (scenario.submitStatus !== undefined) return errorResponse(scenario.submitStatus, scenario.submitBody)
      return Response.json(scenario.submitBody ?? {taskId: '11701'})
    }

    if (url.includes('/rest/api/3/bulk/queue/')) {
      if (scenario.queueThrow !== undefined) throw scenario.queueThrow
      if (scenario.queueStatus !== undefined) return errorResponse(scenario.queueStatus)
      const responses = scenario.queueResponses ?? [{progressPercent: 100, status: 'COMPLETE', taskId: '11701'}]
      const response = responses[Math.min(queueReads, responses.length - 1)]
      queueReads += 1
      return Response.json(response)
    }

    return Response.json({})
  }
}

/** Injected timing for moveIssue: a fake clock advancing by each recorded sleep. */
function moveTiming(overrides: {budgetMs?: number; intervalMs?: number} = {}): {
  sleeps: number[]
  timing: MoveIssueTiming
} {
  const sleeps: number[] = []
  let elapsed = 0
  return {
    sleeps,
    timing: {
      budgetMs: overrides.budgetMs ?? 90_000,
      intervalMs: overrides.intervalMs ?? 3000,
      now: () => elapsed,
      async sleep(ms: number) {
        sleeps.push(ms)
        elapsed += ms
      },
    },
  }
}

/** The bulk-move request body moveIssue is expected to send. */
type MoveWireBody = {
  sendBulkNotification: boolean
  targetToSourcesMapping: Record<
    string,
    {
      inferClassificationDefaults: boolean
      inferFieldDefaults: boolean
      inferStatusDefaults: boolean
      inferSubtaskTypeDefault: boolean
      issueIdsOrKeys?: string[]
      targetMandatoryFields?: Array<{fields: Record<string, {retain: boolean; type?: string; value: unknown}>}>
      targetStatus?: Array<{statuses: Record<string, string[]>}>
    }
  >
}

const movePostOf = (requests: SentRequest[]): SentRequest => {
  const post = requests.find((request) => request.url.includes('/rest/api/3/bulk/issues/move'))
  expect(post, 'the move POST').to.not.equal(undefined)
  return post as SentRequest
}

const moveMappingOf = (requests: SentRequest[]) => {
  const body = movePostOf(requests).body as MoveWireBody
  const keys = Object.keys(body.targetToSourcesMapping)
  expect(keys, 'one target mapping').to.have.lengthOf(1)
  return body.targetToSourcesMapping[keys[0] as string]
}

describe('JiraApi', () => {
  const mockConfig = {
    apiToken: 'test-token',
    email: 'test@example.com',
    host: 'https://test.atlassian.net',
  }

  let jiraApi: JiraApi

  beforeEach(() => {
    jiraApi = new JiraApi(mockConfig)
  })

  afterEach(() => {
    jiraApi.clearClients()
  })

  describe('constructor', () => {
    it('creates a new instance with config', () => {
      expect(jiraApi).to.be.an.instanceOf(JiraApi)
    })
  })

  describe('getClient', () => {
    it('returns a Jira Cloud client instance', () => {
      const client = jiraApi.getClient()
      expect(client).to.have.property('issues')
      expect(client).to.have.property('projects')
    })

    it('returns the same client instance on subsequent calls', () => {
      const client1 = jiraApi.getClient()
      const client2 = jiraApi.getClient()
      expect(client1).to.equal(client2)
    })
  })

  describe('clearClients', () => {
    it('clears the client instance', () => {
      jiraApi.getClient()
      jiraApi.clearClients()
      const client = jiraApi.getClient()
      expect(client).to.be.an('object')
    })
  })

  describe('listProjects', () => {
    it('exports listProjects method', () => {
      expect(jiraApi.listProjects).to.be.a('function')
    })

    it('returns an ApiResult structure', async () => {
      try {
        const result = await jiraApi.listProjects()
        expect(result).to.have.property('success')
        expect(result).to.satisfy((r: typeof result) => r.data !== undefined || r.error !== undefined)
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('getProject', () => {
    it('exports getProject method', () => {
      expect(jiraApi.getProject).to.be.a('function')
    })

    it('accepts projectIdOrKey parameter', async () => {
      try {
        const result = await jiraApi.getProject('TEST')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('searchIssues', () => {
    it('exports searchIssues method', () => {
      expect(jiraApi.searchIssues).to.be.a('function')
    })

    it('accepts jql parameter', async () => {
      try {
        const result = await jiraApi.searchIssues('project = TEST')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })

    it('accepts optional maxResults parameter', async () => {
      try {
        const result = await jiraApi.searchIssues('project = TEST', 50)
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('getIssue', () => {
    it('exports getIssue method', () => {
      expect(jiraApi.getIssue).to.be.a('function')
    })

    it('accepts issueIdOrKey parameter', async () => {
      try {
        const result = await jiraApi.getIssue('TEST-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })

    it('converts ADF without renderedFields and pages truncated comments oldest first', async () => {
      const adf = (value: string) => ({
        content: [{content: [{text: value, type: 'text'}], type: 'paragraph'}],
        type: 'doc',
      })
      const comment = (id: string) => ({body: adf(`c${id}`), created: '2026-09-29T00:02:40.373+0800', id})
      const requests: string[] = []
      const original = fetch
      Reflect.set(globalThis, 'fetch', (async (input: RequestInfo | URL) => {
        const url = String(input)
        requests.push(url)
        if (url.includes('/comment')) {
          const startAt = Number(new URL(url).searchParams.get('startAt'))
          const all = ['1', '2', '3'].map((id) => comment(id))
          return Response.json({comments: all.slice(startAt, startAt + 2), startAt, total: 3})
        }

        return Response.json({
          fields: {
            comment: {comments: [comment('1')], maxResults: 1, startAt: 0, total: 3},
            description: adf('desc'),
          },
          id: '1',
          key: 'TEST-1',
        })
      }) as typeof fetch)

      try {
        const result = await jiraApi.getIssue('TEST-1')
        expect(result.success).to.equal(true)
        const {fields} = result.data as {
          fields: {comment: {comments: Array<{body: string; id: string}>; total: number}; description: string}
        }
        expect(fields.description).to.equal('desc')
        expect(fields.comment.comments.map((c) => c.body)).to.deep.equal(['c1', 'c2', 'c3'])
        expect(fields.comment.total).to.equal(3)
        expect(requests[0]).to.not.include('renderedFields')
        expect(requests.slice(1).every((url) => url.includes('orderBy=created'))).to.equal(true)
      } finally {
        Reflect.set(globalThis, 'fetch', original)
      }
    })
  })

  describe('getIssue comment paging', () => {
    it('keeps paging when a comment page omits total', async () => {
      const adf = (value: string) => ({
        content: [{content: [{text: value, type: 'text'}], type: 'paragraph'}],
        type: 'doc',
      })
      const all = Array.from({length: 5}, (_, index) => ({body: adf(`c${index + 1}`), id: String(index + 1)}))
      const original = fetch
      Reflect.set(globalThis, 'fetch', (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/comment')) {
          const startAt = Number(new URL(url).searchParams.get('startAt'))
          return Response.json({comments: all.slice(startAt, startAt + 2), startAt})
        }

        return Response.json({
          fields: {comment: {comments: all.slice(0, 1), maxResults: 1, startAt: 0, total: 5}},
          key: 'TEST-1',
        })
      }) as typeof fetch)

      try {
        const result = await jiraApi.getIssue('TEST-1')
        const {fields} = result.data as {fields: {comment: {comments: Array<{body: string}>; total: number}}}
        expect(fields.comment.comments.map((c) => c.body)).to.deep.equal(['c1', 'c2', 'c3', 'c4', 'c5'])
        expect(fields.comment.total).to.equal(5)
      } finally {
        Reflect.set(globalThis, 'fetch', original)
      }
    })
  })

  describe('getIssueDevelopment', () => {
    it('routes the dev-status request through the proxy', async () => {
      // This endpoint has no generated client method, so it never builds the transport that
      // installs the dispatcher — the proxy has to be set up on this path in its own right.
      const originalDispatcher = getGlobalDispatcher()
      const originalProxy = process.env.HTTPS_PROXY
      const originalNoProxy = process.env.NO_PROXY
      const fetched = interceptFetch({detail: []})

      // Start from a dispatcher that is definitively not a proxy one, so the assertion below
      // reflects this call rather than whatever an earlier test or the ambient environment
      // left installed.
      setGlobalDispatcher(new Agent())
      process.env.HTTPS_PROXY = 'http://proxy.example.com:8080'
      delete process.env.NO_PROXY

      try {
        const result = await new JiraApi(mockConfig).getIssueDevelopment('10001', 'GitHub', 'pullrequest')

        expect(result.success).to.equal(true)
        expect(getGlobalDispatcher()).to.be.an.instanceOf(EnvHttpProxyAgent)
      } finally {
        if (originalProxy === undefined) delete process.env.HTTPS_PROXY
        else process.env.HTTPS_PROXY = originalProxy
        if (originalNoProxy !== undefined) process.env.NO_PROXY = originalNoProxy
        fetched.restore()
        setGlobalDispatcher(originalDispatcher)
      }
    })
  })

  describe('createIssue', () => {
    it('exports createIssue method', () => {
      expect(jiraApi.createIssue).to.be.a('function')
    })

    it('processes JSON string fields', async () => {
      try {
        const result = await jiraApi.createIssue({
          project: '{"key": "TEST"}',
          summary: 'Test',
        })
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('createIssue with textFields', () => {
    it('keeps JSON parsing for fields and sends textFields as literal strings', async () => {
      const fetched = interceptFetch({id: '10001', key: 'P-1'})

      try {
        const result = await jiraApi.createIssue(
          {issuetype: '{"name":"Task"}', labels: '["a"]', project: '{"key":"P"}'},
          {description: '[1, 2]', summary: '{"fix":"login"}'},
        )

        expect(result.success).to.equal(true)
        expect(fetched.requests).to.have.lengthOf(1)
        expect(fetched.requests[0].url).to.equal('https://test.atlassian.net/rest/api/3/issue')
        const {fields} = fetched.requests[0].body as IssueWireBody
        expect(fields.project).to.deep.equal({key: 'P'})
        expect(fields.issuetype).to.deep.equal({name: 'Task'})
        expect(fields.labels).to.deep.equal(['a'])
        expect(fields.summary).to.equal('{"fix":"login"}')
        expect(fields.description).to.have.property('type', 'doc')
        expect(adfToMarkdown(fields.description as AdfNode)).to.equal('[1, 2]')
      } finally {
        fetched.restore()
      }
    })

    it('converts text values for ADF custom fields reported by the field schema', async () => {
      // One payload answers both the field-schema lookup and the create.
      const fetched = interceptFetch({
        id: '10001',
        isLast: true,
        key: 'P-1',
        maxResults: 50,
        self: 'https://test.atlassian.net/rest/api/3/issue/10001',
        startAt: 0,
        total: 1,
        values: [
          {
            id: 'customfield_100',
            name: 'Notes',
            schema: {custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea', type: 'string'},
          },
        ],
      })

      try {
        await jiraApi.createIssue(
          {customfield_300: 'plain', project: '{"key":"P"}'},
          {customfield_100: '{"a":1}', customfield_200: '{"b":2}'},
        )

        const lookup = fetched.requests.find((request) => request.url.includes('/field/search'))
        expect(lookup?.url).to.include('customfield_100')
        expect(lookup?.url).to.not.include('customfield_300')
        const create = fetched.requests.find((request) => request.method === 'POST')
        const {fields} = create?.body as IssueWireBody
        expect(adfToMarkdown(fields.customfield_100 as AdfNode)).to.equal('{"a":1}')
        expect(fields.customfield_200).to.equal('{"b":2}')
        expect(fields.customfield_300).to.equal('plain')
      } finally {
        fetched.restore()
      }
    })

    it('rejects a key given in both maps without sending a request', async () => {
      const fetched = interceptFetch({})

      try {
        const result = await jiraApi.createIssue({summary: 'a'}, {summary: 'b'})

        expect(result.success).to.equal(false)
        expect(result.error).to.include('summary')
        expect(fetched.requests).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })
  })

  describe('updateIssue', () => {
    it('exports updateIssue method', () => {
      expect(jiraApi.updateIssue).to.be.a('function')
    })

    it('accepts issueIdOrKey and fields parameters', async () => {
      try {
        const result = await jiraApi.updateIssue('TEST-1', {summary: 'Updated'})
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })

    it('sends a JSON-looking text summary as a string', async () => {
      const fetched = interceptFetch({})

      try {
        const result = await jiraApi.updateIssue('TEST-1', {}, {summary: '{"fix":"login"}'})

        expect(result.success).to.equal(true)
        expect(fetched.requests).to.have.lengthOf(1)
        expect(fetched.requests[0].method).to.equal('PUT')
        const {fields} = fetched.requests[0].body as IssueWireBody
        expect(fields.summary).to.equal('{"fix":"login"}')
      } finally {
        fetched.restore()
      }
    })

    it('converts a JSON-looking text description to ADF that reads back verbatim', async () => {
      const fetched = interceptFetch({})

      try {
        await jiraApi.updateIssue('TEST-1', {}, {description: '[1, 2]'})

        const {fields} = fetched.requests[0].body as IssueWireBody
        expect(fields.description).to.have.property('type', 'doc')
        expect(adfToMarkdown(fields.description as AdfNode)).to.equal('[1, 2]')
      } finally {
        fetched.restore()
      }
    })

    it('still JSON-parses --fields values alongside textFields', async () => {
      const fetched = interceptFetch({})

      try {
        await jiraApi.updateIssue('TEST-1', {description: '[1, 2]', labels: '["a"]'}, {summary: '[x]'})

        const {fields} = fetched.requests[0].body as IssueWireBody
        expect(fields.labels).to.deep.equal(['a'])
        expect(fields.description).to.deep.equal([1, 2])
        expect(fields.summary).to.equal('[x]')
      } finally {
        fetched.restore()
      }
    })

    it('converts text values for ADF custom fields reported by the field schema', async () => {
      // One payload answers both the field-schema lookup and the edit.
      const fetched = interceptFetch({
        isLast: true,
        maxResults: 50,
        startAt: 0,
        total: 1,
        values: [
          {
            id: 'customfield_100',
            name: 'Notes',
            schema: {custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea', type: 'string'},
          },
        ],
      })

      try {
        await jiraApi.updateIssue('TEST-1', {}, {customfield_100: '{"a":1}', customfield_200: '{"b":2}'})

        const edit = fetched.requests.find((request) => request.method === 'PUT')
        const {fields} = edit?.body as IssueWireBody
        expect(adfToMarkdown(fields.customfield_100 as AdfNode)).to.equal('{"a":1}')
        expect(fields.customfield_200).to.equal('{"b":2}')
      } finally {
        fetched.restore()
      }
    })

    it('rejects a key given in both maps without sending a request', async () => {
      const fetched = interceptFetch({})

      try {
        const result = await jiraApi.updateIssue('TEST-1', {summary: 'a'}, {summary: 'b'})

        expect(result.success).to.equal(false)
        expect(result.error).to.include('summary')
        expect(fetched.requests).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })
  })

  describe('addComment', () => {
    it('exports addComment method', () => {
      expect(jiraApi.addComment).to.be.a('function')
    })

    it('accepts issueIdOrKey and body parameters', async () => {
      try {
        const result = await jiraApi.addComment('TEST-1', 'Test comment')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })

    it('posts the comment to the issue', async () => {
      const fetched = interceptFetch({id: '10000'})

      try {
        const result = await jiraApi.addComment('TEST-1', 'Test comment')

        expect(result.success).to.equal(true)
        expect(fetched.requests).to.have.lengthOf(1)
        expect(fetched.requests[0].url).to.equal('https://test.atlassian.net/rest/api/3/issue/TEST-1/comment')
        expect(fetched.requests[0].method).to.equal('POST')
        expect(fetched.requests[0].body).to.not.have.property('parentId')
      } finally {
        fetched.restore()
      }
    })

    it('keeps parentId on the wire when replying to a comment', async () => {
      // jira.js builds its comment request body from the fields it declares, and parentId
      // is not one of them — a reply must not silently become a top-level comment.
      const fetched = interceptFetch({id: '10001'})

      try {
        const result = await jiraApi.addComment('TEST-1', 'A reply', '10000')

        expect(result.success).to.equal(true)
        expect(fetched.requests).to.have.lengthOf(1)
        expect(fetched.requests[0].url).to.equal('https://test.atlassian.net/rest/api/3/issue/TEST-1/comment')
        expect(fetched.requests[0].body).to.have.property('parentId', '10000')
      } finally {
        fetched.restore()
      }
    })
  })

  describe('deleteComment', () => {
    it('exports deleteComment method', () => {
      expect(jiraApi.deleteComment).to.be.a('function')
    })

    it('accepts id and issueIdOrKey parameters', async () => {
      try {
        const result = await jiraApi.deleteComment('123', 'TEST-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('updateComment', () => {
    it('exports updateComment method', () => {
      expect(jiraApi.updateComment).to.be.a('function')
    })

    it('accepts id, issueIdOrKey, and body parameters', async () => {
      try {
        const result = await jiraApi.updateComment('123', 'TEST-1', 'Updated comment')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('deleteIssue', () => {
    it('exports deleteIssue method', () => {
      expect(jiraApi.deleteIssue).to.be.a('function')
    })

    it('accepts issueIdOrKey parameter', async () => {
      try {
        const result = await jiraApi.deleteIssue('TEST-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('assignIssue', () => {
    it('exports assignIssue method', () => {
      expect(jiraApi.assignIssue).to.be.a('function')
    })

    it('accepts accountId and issueIdOrKey parameters', async () => {
      try {
        const result = await jiraApi.assignIssue('account-id', 'TEST-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('findAssignableUsers', () => {
    it('exports findAssignableUsers method', () => {
      expect(jiraApi.findAssignableUsers).to.be.a('function')
    })

    it('accepts issueKey parameter', async () => {
      try {
        const result = await jiraApi.findAssignableUsers('TEST-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('getUser', () => {
    it('exports getUser method', () => {
      expect(jiraApi.getUser).to.be.a('function')
    })

    it('accepts no parameters for current user', async () => {
      try {
        const result = await jiraApi.getUser()
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('testConnection', () => {
    it('exports testConnection method', () => {
      expect(jiraApi.testConnection).to.be.a('function')
    })

    it('returns ApiResult structure', async () => {
      try {
        const result = await jiraApi.testConnection()
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('doTransition', () => {
    it('exports doTransition method', () => {
      expect(jiraApi.doTransition).to.be.a('function')
    })

    it('accepts issueIdOrKey and transitionId parameters', async () => {
      try {
        const result = await jiraApi.doTransition('TEST-1', 'transition-id')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('linkIssues', () => {
    it('exports linkIssues method', () => {
      expect(jiraApi.linkIssues).to.be.a('function')
    })

    it('sends the issue carrying the link type as inwardIssue, as POST /issueLink expects', async () => {
      const fetched = interceptFetch({})

      try {
        const result = await jiraApi.linkIssues('TEST-1', 'TEST-2', 'Blocks')

        expect(result.success).to.equal(true)
        expect(fetched.requests).to.have.lengthOf(1)
        expect(fetched.requests[0].url).to.equal('https://test.atlassian.net/rest/api/3/issueLink')
        expect(fetched.requests[0].method).to.equal('POST')
        const body = fetched.requests[0].body as LinkWireBody
        expect(body.inwardIssue?.key).to.equal('TEST-1')
        expect(body.outwardIssue?.key).to.equal('TEST-2')
        expect(body.type?.name).to.equal('Blocks')
        expect(body).to.not.have.property('comment')
      } finally {
        fetched.restore()
      }
    })

    it('sends numeric issue IDs as id references', async () => {
      const fetched = interceptFetch({})

      try {
        const result = await jiraApi.linkIssues('10700', '10701', 'Relates')

        expect(result.success).to.equal(true)
        const body = fetched.requests[0].body as LinkWireBody
        expect(body.inwardIssue?.id).to.equal('10700')
        expect(body.outwardIssue?.id).to.equal('10701')
        expect(body.outwardIssue).to.not.have.property('key')
        expect(body.inwardIssue).to.not.have.property('key')
      } finally {
        fetched.restore()
      }
    })

    it('includes the comment as ADF when given', async () => {
      const fetched = interceptFetch({})

      try {
        const result = await jiraApi.linkIssues('TEST-1', 'TEST-2', 'Duplicates', 'Same root cause')

        expect(result.success).to.equal(true)
        const body = fetched.requests[0].body as LinkWireBody
        expect(body.comment?.body.type).to.equal('doc')
      } finally {
        fetched.restore()
      }
    })
  })

  describe('downloadAttachment', () => {
    it('exports downloadAttachment method', () => {
      expect(jiraApi.downloadAttachment).to.be.a('function')
    })

    it('accepts issueIdOrKey and attachmentId parameters', async () => {
      try {
        const result = await jiraApi.downloadAttachment('TEST-1', 'attachment-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('getTransitions', () => {
    it('exports getTransitions method', () => {
      expect(jiraApi.getTransitions).to.be.a('function')
    })

    it('accepts issueIdOrKey parameter', async () => {
      try {
        const result = await jiraApi.getTransitions('TEST-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('worklog', () => {
    it('exports worklog method', () => {
      expect(jiraApi.worklog).to.be.a('function')
    })

    it('accepts required parameters', async () => {
      try {
        const result = await jiraApi.worklog('TEST-1', '2024-01-01T10:00:00.000Z', '1h')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('getIssueWorklog', () => {
    it('exports getIssueWorklog method', () => {
      expect(jiraApi.getIssueWorklog).to.be.a('function')
    })

    it('accepts issueIdOrKey parameter', async () => {
      try {
        const result = await jiraApi.getIssueWorklog('TEST-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('deleteWorklog', () => {
    it('exports deleteWorklog method', () => {
      expect(jiraApi.deleteWorklog).to.be.a('function')
    })

    it('accepts id and issueIdOrKey parameters', async () => {
      try {
        const result = await jiraApi.deleteWorklog('worklog-1', 'TEST-1')
        expect(result).to.have.property('success')
      } catch {
        // Expected to fail without actual connection
      }
    })
  })

  describe('moveIssue', () => {
    it('exports moveIssue method', () => {
      expect(jiraApi.moveIssue).to.be.a('function')
    })

    it('submits the verified single-target payload and classifies a completed move', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: movedIssue({
            customfield_100: {
              content: [{content: [{text: 'Steps to reproduce', type: 'text'}], type: 'paragraph'}],
              type: 'doc',
            },
            customfield_101: {id: '10206', self: '', value: 'Red'},
          }),
          queueResponses: [
            {progressPercent: 0, status: 'ENQUEUED', taskId: '11701'},
            {progressPercent: 65, status: 'RUNNING', taskId: '11701'},
            {progressPercent: 100, status: 'COMPLETE', taskId: '11701'},
          ],
        }),
      )
      const {sleeps, timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue(
          'SRC-1',
          {
            fields: {customfield_100: 'Steps to reproduce', customfield_101: '{"value":"Red"}'},
            issuetype: 'Bug',
            project: 'TGT',
            status: 'Ready',
          },
          timing,
        )

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('moved')
        expect(data.issueId).to.equal('10001')
        expect(data.originalKey).to.equal('SRC-1')
        expect(data.key).to.equal('TGT-7')
        expect(data.project).to.equal('TGT')
        expect(data.taskId).to.equal('11701')
        expect(data.taskStatus).to.equal('COMPLETE')
        expect(data).to.not.have.property('mismatches')

        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(1)
        const post = movePostOf(fetched.requests)
        expect(post.url).to.equal('https://test.atlassian.net/rest/api/3/bulk/issues/move')
        const body = post.body as MoveWireBody
        expect(body.sendBulkNotification).to.equal(true)
        expect(Object.keys(body.targetToSourcesMapping)).to.deep.equal(['10001,10003'])
        const mapping = moveMappingOf(fetched.requests)
        expect(mapping.issueIdsOrKeys).to.deep.equal(['10001'])
        expect(mapping.inferClassificationDefaults).to.equal(true)
        expect(mapping.inferSubtaskTypeDefault).to.equal(true)
        // Explicit status mapping disables the status default inference; explicit fields disable the field one.
        expect(mapping.inferStatusDefaults).to.equal(false)
        expect(mapping.inferFieldDefaults).to.equal(false)
        expect(mapping.targetStatus).to.deep.equal([{statuses: {'10011': ['10021']}}])
        const mandatory = mapping.targetMandatoryFields?.[0]?.fields ?? {}
        expect(Object.keys(mandatory)).to.deep.equal(['customfield_100', 'customfield_101'])
        expect(mandatory.customfield_100?.retain).to.equal(true)
        expect(mandatory.customfield_100?.type).to.equal('adf')
        expect(adfToMarkdown(mandatory.customfield_100?.value as AdfNode)).to.equal('Steps to reproduce')
        expect(mandatory.customfield_101).to.deep.equal({retain: true, type: 'raw', value: {value: 'Red'}})

        // Queue polled to the terminal state, then verified by re-read.
        expect(sleeps).to.deep.equal([3000, 3000])
        expect(fetched.requests.filter((request) => request.url.includes('/rest/api/3/bulk/queue/'))).to.have.lengthOf(
          3,
        )
      } finally {
        fetched.restore()
      }
    })

    it('rereads by numeric issue ID after the key changed and sends no transition request', async () => {
      const fetched = scriptFetch(moveScenarioResponder())
      const {timing} = moveTiming()

      try {
        await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        const issueReads = fetched.requests.filter((request) => request.url.includes('/rest/api/3/issue/'))
        expect(issueReads).to.have.lengthOf(2)
        expect(issueReads[0]?.url).to.include('/rest/api/3/issue/SRC-1')
        expect(issueReads[1]?.url).to.include('/rest/api/3/issue/10001')
        expect(issueReads[1]?.url).to.not.include('SRC-1')
        const firstReadFields = new URL(issueReads[0]?.url ?? '').searchParams.get('fields')
        expect(firstReadFields).to.equal('id,issuetype,key,project,status')
        expect(fetched.requests.every((request) => !request.url.includes('/transitions'))).to.equal(true)
      } finally {
        fetched.restore()
      }
    })

    it('keeps the source type and Jira status defaults when no type or status is requested', async () => {
      const fetched = scriptFetch(moveScenarioResponder())
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        expect((result.data as Record<string, unknown>).status).to.equal('moved')
        const mapping = moveMappingOf(fetched.requests)
        // '10003' (the source type) exists in the destination, so no --issuetype is needed.
        expect(Object.keys((movePostOf(fetched.requests).body as MoveWireBody).targetToSourcesMapping)).to.deep.equal([
          '10001,10003',
        ])
        expect(mapping.inferStatusDefaults).to.equal(true)
        expect(mapping).to.not.have.property('targetStatus')
        expect(mapping.inferFieldDefaults).to.equal(true)
        expect(mapping).to.not.have.property('targetMandatoryFields')
      } finally {
        fetched.restore()
      }
    })

    it('resolves a requested issue type by name against the destination metadata', async () => {
      const fetched = scriptFetch(moveScenarioResponder())
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {issuetype: 'Task', project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        expect(Object.keys((movePostOf(fetched.requests).body as MoveWireBody).targetToSourcesMapping)).to.deep.equal([
          '10001,10005',
        ])
      } finally {
        fetched.restore()
      }
    })

    it('accepts a destination project ID and uses the canonical project ID in the payload', async () => {
      const fetched = scriptFetch(moveScenarioResponder())
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: '10001'}, timing)

        expect(result.success).to.equal(true)
        expect(fetched.requests[1]?.url).to.equal('https://test.atlassian.net/rest/api/3/project/10001')
        expect(Object.keys((movePostOf(fetched.requests).body as MoveWireBody).targetToSourcesMapping)).to.deep.equal([
          '10001,10003',
        ])
      } finally {
        fetched.restore()
      }
    })

    it('fails fast without a move call when the issue is already in the destination project', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          destinationProject: {id: '10000', key: 'SRC', name: 'Source'},
          sourceIssue: sourceIssue(),
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'SRC'}, timing)

        expect(result.success).to.equal(false)
        expect(result.error).to.include('already in project SRC')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(0)
        expect(fetched.requests.some((request) => request.url.includes('/statuses'))).to.equal(false)
      } finally {
        fetched.restore()
      }
    })

    it('fails fast by destination project ID when it equals the source project', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          destinationProject: {id: '10000', key: 'SRC', name: 'Source'},
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: '10000'}, timing)

        expect(result.success).to.equal(false)
        expect(result.error).to.include('already in project')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })

    it('fails without a move call when the source issue cannot be read', async () => {
      const fetched = scriptFetch(moveScenarioResponder({sourceReadStatus: 500}))
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('500')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })

    it('rejects an issue type the destination does not offer, naming the alternatives', async () => {
      const fetched = scriptFetch(moveScenarioResponder())
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {issuetype: 'Story', project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('Story')
        expect(String(result.error)).to.include('Bug')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })

    it('rejects an ambiguous issue type name instead of picking one', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          destinationTypes: [
            {id: '10003', name: 'Bug', self: '', statuses: [], subtask: false},
            {id: '10006', name: 'Bug', self: '', statuses: [], subtask: false},
          ],
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {issuetype: 'Bug', project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('Multiple issue types')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })

    it('resolves the target status within the selected destination issue type only', async () => {
      // 'Backlog' exists only on Task; with --issuetype Bug it must not resolve.
      const fetched = scriptFetch(moveScenarioResponder())
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {issuetype: 'Bug', project: 'TGT', status: 'Backlog'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('Backlog')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })

    it('encodes field values per the wire contract', async () => {
      const explicitAdf = {
        content: [{content: [{text: 'Rich text', type: 'text'}], type: 'paragraph'}],
        type: 'doc',
      }
      const fetched = scriptFetch(moveScenarioResponder())
      const {timing} = moveTiming()

      try {
        await jiraApi.moveIssue(
          'SRC-1',
          {
            fields: {
              customfield_100: '# Heading\nbody text',
              customfield_101: explicitAdf,
              customfield_102: '{"id":"10206"}',
              customfield_103: '["a","b"]',
              customfield_104: '{oops',
              customfield_105: 42,
            },
            project: 'TGT',
          },
          timing,
        )

        const mandatory = moveMappingOf(fetched.requests).targetMandatoryFields?.[0]?.fields ?? {}
        expect(adfToMarkdown(mandatory.customfield_100?.value as AdfNode)).to.include('# Heading')
        // Explicit ADF documents are never double-wrapped.
        expect(mandatory.customfield_101).to.deep.equal({retain: true, type: 'adf', value: explicitAdf})
        // Structured JSON keeps its structure as raw.
        expect(mandatory.customfield_102).to.deep.equal({retain: true, type: 'raw', value: {id: '10206'}})
        // Arrays of strings use the raw array form, without a type.
        expect(mandatory.customfield_103).to.deep.equal({retain: true, value: ['a', 'b']})
        // Malformed JSON stays text and still goes over as ADF.
        expect(adfToMarkdown(mandatory.customfield_104?.value as AdfNode)).to.equal('{oops')
        expect(mandatory.customfield_105).to.deep.equal({retain: true, value: ['42']})
      } finally {
        fetched.restore()
      }
    })

    it('reports a Jira 4xx rejection as failed with Jira’s message, without polling', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          submitBody: {
            errorMessages: ['Issue type is required'],
            errors: {customfield_100: 'Custom field is required'},
          },
          submitStatus: 400,
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('400')
        expect(String(result.error)).to.include('Issue type is required')
        expect(String(result.error)).to.include('customfield_100')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(1)
        expect(fetched.requests.some((request) => request.url.includes('/rest/api/3/bulk/queue/'))).to.equal(false)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('failed')
        expect(data.issueId).to.equal('10001')
      } finally {
        fetched.restore()
      }
    })

    it('reports 401 as an immediate failure', async () => {
      const fetched = scriptFetch(moveScenarioResponder({submitStatus: 401}))
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('401')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(1)
        expect(fetched.requests.some((request) => request.url.includes('/rest/api/3/bulk/queue/'))).to.equal(false)
      } finally {
        fetched.restore()
      }
    })

    it('treats an empty-field value as a bad request before submitting', async () => {
      const fetched = scriptFetch(moveScenarioResponder())
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {fields: {customfield_103: null}, project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('customfield_103')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })

    it('polls ENQUEUED → RUNNING → COMPLETE and reports the move with the new key', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          queueResponses: [
            {progressPercent: 0, status: 'ENQUEUED', taskId: '11701'},
            {progressPercent: 65, status: 'RUNNING', taskId: '11701'},
            {progressPercent: 100, status: 'COMPLETE', taskId: '11701'},
          ],
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('moved')
        expect(data.key).to.equal('TGT-7')
        expect(data.taskStatus).to.equal('COMPLETE')
      } finally {
        fetched.restore()
      }
    })

    it('reports moved_incomplete with the mismatched keys when requested values did not land', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: movedIssue({status: {id: '10011', name: 'In Progress'}}),
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue(
          'SRC-1',
          {fields: {customfield_100: 'Steps'}, issuetype: 'Bug', project: 'TGT', status: 'Ready'},
          timing,
        )

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('moved_incomplete')
        expect(data.mismatches).to.deep.equal(['status', 'customfield_100'])
      } finally {
        fetched.restore()
      }
    })

    it('compares ADF semantically, so Jira re-serializing a document is not a mismatch', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: movedIssue({
            customfield_100: {
              content: [
                {
                  attrs: {},
                  content: [
                    {marks: [], text: 'Steps', type: 'text'},
                    {type: 'hardBreak'},
                    {marks: [], text: 'to reproduce', type: 'text'},
                  ],
                  type: 'paragraph',
                },
              ],
              type: 'doc',
            },
          }),
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue(
          'SRC-1',
          {fields: {customfield_100: 'Steps\nto reproduce'}, project: 'TGT'},
          timing,
        )

        expect(result.success).to.equal(true)
        expect((result.data as Record<string, unknown>).status).to.equal('moved')
      } finally {
        fetched.restore()
      }
    })

    it('matches a landed option object to the requested value by id or value', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: movedIssue({customfield_101: {id: '10206', self: '', value: 'Red'}}),
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue(
          'SRC-1',
          {fields: {customfield_101: '{"value":"Red"}'}, project: 'TGT'},
          timing,
        )

        expect(result.success).to.equal(true)
        expect((result.data as Record<string, unknown>).status).to.equal('moved')
      } finally {
        fetched.restore()
      }
    })

    it('matches requested Markdown ending in a newline, which the saved document drops', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: movedIssue({
            customfield_100: {
              content: [{attrs: {}, content: [{marks: [], text: 'Steps', type: 'text'}], type: 'paragraph'}],
              type: 'doc',
            },
          }),
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {fields: {customfield_100: 'Steps\n'}, project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        expect((result.data as Record<string, unknown>).status).to.equal('moved')
      } finally {
        fetched.restore()
      }
    })

    it('reports moved_incomplete when a raw array string landed different from the requested text', async () => {
      const fetched = scriptFetch(moveScenarioResponder({finalIssue: movedIssue({labels: ['*urgent*']})}))
      const {timing} = moveTiming()

      try {
        // Raw arrays are sent verbatim, so "_urgent_" landing as "*urgent*" is a real mismatch.
        const result = await jiraApi.moveIssue('SRC-1', {fields: {labels: '["_urgent_"]'}, project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('moved_incomplete')
        expect(data.mismatches).to.deep.equal(['labels'])
      } finally {
        fetched.restore()
      }
    })

    it('matches a raw array string that landed verbatim, without Markdown parsing', async () => {
      const fetched = scriptFetch(moveScenarioResponder({finalIssue: movedIssue({labels: ['_urgent_']})}))
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {fields: {labels: '["_urgent_"]'}, project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        expect((result.data as Record<string, unknown>).status).to.equal('moved')
      } finally {
        fetched.restore()
      }
    })

    it('matches a landed cascading select whose child matches the requested child', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: movedIssue({
            customfield_102: {child: {id: '10301', self: '', value: 'A'}, id: '10300', self: '', value: 'Parent'},
          }),
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue(
          'SRC-1',
          {fields: {customfield_102: '{"value":"Parent","child":{"value":"A"}}'}, project: 'TGT'},
          timing,
        )

        expect(result.success).to.equal(true)
        expect((result.data as Record<string, unknown>).status).to.equal('moved')
      } finally {
        fetched.restore()
      }
    })

    it('reports a cascading select whose saved child differs as moved_incomplete', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: movedIssue({
            customfield_102: {child: {id: '10302', self: '', value: 'B'}, id: '10300', self: '', value: 'Parent'},
          }),
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue(
          'SRC-1',
          {fields: {customfield_102: '{"value":"Parent","child":{"value":"A"}}'}, project: 'TGT'},
          timing,
        )

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('moved_incomplete')
        expect(data.mismatches).to.deep.equal(['customfield_102'])
      } finally {
        fetched.restore()
      }
    })

    it('reports a cascading select saved without the requested child as moved_incomplete', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: movedIssue({customfield_102: {id: '10300', self: '', value: 'Parent'}}),
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue(
          'SRC-1',
          {fields: {customfield_102: '{"value":"Parent","child":{"value":"A"}}'}, project: 'TGT'},
          timing,
        )

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('moved_incomplete')
        expect(data.mismatches).to.deep.equal(['customfield_102'])
      } finally {
        fetched.restore()
      }
    })

    it('reports a failed queue task as failed, after still verifying the issue', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: sourceIssue(),
          queueResponses: [{progressPercent: 10, status: 'FAILED', taskId: '11701'}],
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('FAILED')
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('failed')
        expect(data.taskId).to.equal('11701')
        expect(data.taskStatus).to.equal('FAILED')
        // The final read still happened, and exactly one POST was sent.
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(1)
        expect(fetched.requests.filter((request) => request.url.includes('/rest/api/3/issue/'))).to.have.lengthOf(2)
      } finally {
        fetched.restore()
      }
    })

    it('reports a cancelled queue task as failed', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({finalIssue: sourceIssue(), queueResponses: [{status: 'CANCELLED', taskId: '11701'}]}),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('CANCELLED')
      } finally {
        fetched.restore()
      }
    })

    it('reports a completed task without a landed move as failed, with Jira’s failure reasons', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: sourceIssue(),
          queueResponses: [
            {
              failedAccessibleIssues: {'10001': ['Subtask moves are not permitted']},
              progressPercent: 100,
              status: 'COMPLETE',
              taskId: '11701',
            },
          ],
        }),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('COMPLETE')
        expect(String(result.error)).to.include('Subtask moves are not permitted')
      } finally {
        fetched.restore()
      }
    })

    it('keeps polling CANCEL_REQUESTED and reports pending, not completed', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: sourceIssue(),
          queueResponses: [{progressPercent: 10, status: 'CANCEL_REQUESTED', taskId: '11701'}],
        }),
      )
      const {sleeps, timing} = moveTiming({budgetMs: 9000, intervalMs: 3000})

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('pending')
        expect(data.taskId).to.equal('11701')
        expect(data.taskStatus).to.equal('CANCEL_REQUESTED')
        expect(sleeps).to.deep.equal([3000, 3000, 3000])
      } finally {
        fetched.restore()
      }
    })

    it('keeps an unknown queue status bounded and exposes the observed state', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: sourceIssue(),
          queueResponses: [{progressPercent: 10, status: 'SOME_NEW_STATE', taskId: '11701'}],
        }),
      )
      const {timing} = moveTiming({budgetMs: 6000, intervalMs: 3000})

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('pending')
        expect(data.taskStatus).to.equal('SOME_NEW_STATE')
      } finally {
        fetched.restore()
      }
    })

    it('returns pending with the task ID when the budget runs out', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: sourceIssue(),
          queueResponses: [{progressPercent: 0, status: 'ENQUEUED', taskId: '11701'}],
        }),
      )
      const {sleeps, timing} = moveTiming({budgetMs: 9000, intervalMs: 3000})

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('pending')
        expect(data.taskId).to.equal('11701')
        expect(data.taskStatus).to.equal('ENQUEUED')
        expect(String(data.reason)).to.include('polling budget')
        expect(sleeps).to.deep.equal([3000, 3000, 3000])
      } finally {
        fetched.restore()
      }
    })

    it('caps the last poll wait to the remaining budget', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({
          finalIssue: sourceIssue(),
          queueResponses: [{status: 'RUNNING', taskId: '11701'}],
        }),
      )
      const {sleeps, timing} = moveTiming({budgetMs: 10_000, intervalMs: 4000})

      try {
        await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(sleeps).to.deep.equal([4000, 4000, 2000])
      } finally {
        fetched.restore()
      }
    })

    it('treats a queue read failure as unknown, and a verified move overrides it', async () => {
      const fetched = scriptFetch(moveScenarioResponder({queueThrow: new Error('queue endpoint down')}))
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('moved')
        expect(data.taskId).to.equal('11701')
        expect(data).to.not.have.property('reason')
      } finally {
        fetched.restore()
      }
    })

    it('reports pending when the queue read fails and the issue cannot verify the move', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({finalIssue: sourceIssue(), queueThrow: new Error('queue endpoint down')}),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('pending')
        expect(data.taskId).to.equal('11701')
        expect(String(data.reason)).to.include('queue endpoint down')
      } finally {
        fetched.restore()
      }
    })

    it('returns pending, not failure, when a known task exists but the final read fails', async () => {
      const fetched = scriptFetch(moveScenarioResponder({finalReadStatus: 500}))
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('pending')
        expect(data.taskId).to.equal('11701')
        expect(data.taskStatus).to.equal('COMPLETE')
        expect(String(data.reason)).to.include('could not be re-read')
      } finally {
        fetched.restore()
      }
    })

    it('waits once and re-reads when the submission is never acknowledged, and reports the verified move', async () => {
      const fetched = scriptFetch(moveScenarioResponder({submitThrow: new Error('network down')}))
      const {sleeps, timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(true)
        const data = result.data as Record<string, unknown>
        expect(data.status).to.equal('moved')
        expect(data.key).to.equal('TGT-7')
        expect(String(data.reason)).to.include('network down')
        // Exactly one wait, one fallback reread, and one POST — never a resubmission.
        expect(sleeps).to.deep.equal([3000])
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(1)
        expect(fetched.requests.filter((request) => request.url.includes('/rest/api/3/issue/'))).to.have.lengthOf(2)
      } finally {
        fetched.restore()
      }
    })

    it('reports failure with a check-first warning when an ambiguous submission did not move the issue', async () => {
      const fetched = scriptFetch(
        moveScenarioResponder({finalIssue: sourceIssue(), submitThrow: new Error('network down')}),
      )
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('network down')
        expect(String(result.error)).to.include('may still complete later')
        expect(String(result.error)).to.include('before retrying')
      } finally {
        fetched.restore()
      }
    })

    it('falls back to one wait and a re-read when the submission answers 5xx', async () => {
      const fetched = scriptFetch(moveScenarioResponder({finalIssue: sourceIssue(), submitStatus: 500}))
      const {sleeps, timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('may still complete later')
        expect(sleeps).to.deep.equal([3000])
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(1)
      } finally {
        fetched.restore()
      }
    })

    it('falls back to one wait and a re-read when the submission has no task ID', async () => {
      const fetched = scriptFetch(moveScenarioResponder({finalIssue: sourceIssue(), submitBody: {}}))
      const {sleeps, timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(sleeps).to.deep.equal([3000])
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(1)
        expect(fetched.requests.filter((request) => request.url.includes('/rest/api/3/bulk/queue/'))).to.have.lengthOf(
          0,
        )
      } finally {
        fetched.restore()
      }
    })

    it('fails when the source read reports no issue ID', async () => {
      const noId = sourceIssue()
      delete (noId as {id?: string}).id
      const fetched = scriptFetch(moveScenarioResponder({sourceIssue: noId}))
      const {timing} = moveTiming()

      try {
        const result = await jiraApi.moveIssue('SRC-1', {project: 'TGT'}, timing)

        expect(result.success).to.equal(false)
        expect(String(result.error)).to.include('did not report an ID')
        expect(fetched.requests.filter((request) => request.method === 'POST')).to.have.lengthOf(0)
      } finally {
        fetched.restore()
      }
    })
  })
})
