/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable new-cap */
import {expect} from 'chai'
import esmock from 'esmock'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

import {createMockConfig} from '../../../helpers/config-mock.js'
import {mockStdin} from '../../../helpers/stdin-mock.js'

describe('issue:move', () => {
  let IssueMove: any
  let mockCreateProfileManager: any
  let mockMoveIssue: any
  let mockClearClients: any
  let logOutput: string[]
  let authResult: any
  let clearClientsCalls: number
  let moveIssueCalls: Array<{config: any; issueIdOrKey: string; options: any}>
  let moveIssueResult: any
  let moveIssueThrow: any
  let profileCalls: Array<{config: any; file: string; name: null | string | undefined}>

  const auth = {
    apiToken: 'test-token',
    email: 'test@example.com',
    host: 'https://test.atlassian.net',
  }

  const movedResult = () => ({
    data: {
      issueId: '10001',
      key: 'TGT-7',
      mismatches: [],
      originalKey: 'PROJ-123',
      project: 'TGT',
      status: 'moved',
      taskId: '117001',
      taskStatus: 'COMPLETE',
    },
    success: true,
  })

  beforeEach(async () => {
    logOutput = []
    authResult = {...auth}
    clearClientsCalls = 0
    moveIssueCalls = []
    moveIssueResult = null
    moveIssueThrow = null
    profileCalls = []

    mockCreateProfileManager = (config: any, name: null | string, file: string) => {
      profileCalls.push({config, file, name})
      return {loadAuthConfig: async () => authResult}
    }

    mockMoveIssue = async (config: any, issueIdOrKey: string, options: any) => {
      moveIssueCalls.push({config, issueIdOrKey, options})
      if (moveIssueThrow) throw moveIssueThrow
      return moveIssueResult ?? movedResult()
    }

    mockClearClients = () => {
      clearClientsCalls++
    }

    IssueMove = await esmock('../../../../src/commands/jira/issue/move.js', {
      '../../../../src/jira/jira-client.js': {
        clearClients: mockClearClients,
        moveIssue: mockMoveIssue,
      },
      '@hesed/plugin-lib': {createProfileManager: mockCreateProfileManager},
    })
  })

  afterEach(() => {
    process.exitCode = undefined
  })

  const newCommand = (argv: string[]) => {
    const command = new IssueMove.default(argv, createMockConfig())
    // Default JSON output prints through log() only under _run(); capture it
    // so tests never write to the console.
    command.log = (output?: string) => {
      logOutput.push(String(output))
    }

    return command
  }

  // _run()'s JSON print goes through console.log (ux.stdout), not log();
  // capture it like log() and tests driving _run() must restore this.
  const silenceStdout = (): (() => void) => {
    const originalLog = console.log
    console.log = (output?: string) => {
      logOutput.push(String(output))
    }

    return () => {
      console.log = originalLog
    }
  }

  it('moves an issue with the minimal invocation', async () => {
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    const result = await command.run()

    expect(result).to.not.be.null
    expect(result.success).to.be.true
    expect(result.data.status).to.equal('moved')
    expect(moveIssueCalls).to.have.lengthOf(1)
    expect(moveIssueCalls[0].config).to.deep.equal(auth)
    expect(moveIssueCalls[0].issueIdOrKey).to.equal('PROJ-123')
    expect(moveIssueCalls[0].options).to.deep.equal({fields: {}, issuetype: undefined, project: 'TGT', status: undefined})
  })

  it('moves with issue type, status and field values from the full invocation', async () => {
    const command = newCommand([
      'PROJ-123',
      '--project',
      'TGT',
      '--issuetype',
      'Bug',
      '--status',
      'Ready',
      '--field',
      'customfield_10409=Steps to reproduce the failure.',
      '--profile',
      'work',
    ])

    const result = await command.run()

    expect(result.success).to.be.true
    expect(moveIssueCalls).to.have.lengthOf(1)
    expect(moveIssueCalls[0].options).to.deep.equal({
      fields: {customfield_10409: 'Steps to reproduce the failure.'},
      issuetype: 'Bug',
      project: 'TGT',
      status: 'Ready',
    })
  })

  it('forwards the profile name, the command config and jira-config.json to createProfileManager', async () => {
    const config = createMockConfig()
    const command = new IssueMove.default(['PROJ-123', '--project', 'TGT', '--profile', 'work'], config)
    command.log = (output?: string) => {
      logOutput.push(String(output))
    }

    await command.run()

    expect(profileCalls).to.have.lengthOf(1)
    expect(profileCalls[0].config).to.equal(config)
    expect(profileCalls[0].name).to.equal('work')
    expect(profileCalls[0].file).to.equal('jira-config.json')
  })

  it('uses the default profile when --profile is omitted', async () => {
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    await command.run()

    expect(profileCalls).to.have.lengthOf(1)
    expect(profileCalls[0].name).to.be.undefined
  })

  it('passes a moved ApiResult through unchanged', async () => {
    moveIssueResult = movedResult()
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    const result = await command.run()

    expect(result).to.equal(moveIssueResult)
    expect(result.data.status).to.equal('moved')
  })

  it('passes a moved_incomplete ApiResult through unchanged', async () => {
    moveIssueResult = {
      data: {...movedResult().data, mismatches: ['status'], status: 'moved_incomplete'},
      success: true,
    }
    const command = newCommand(['PROJ-123', '--project', 'TGT', '--status', 'Ready'])

    const result = await command.run()

    expect(result).to.equal(moveIssueResult)
  })

  it('passes a pending ApiResult through unchanged', async () => {
    moveIssueResult = {
      data: {...movedResult().data, key: 'PROJ-123', project: 'PROJ', status: 'pending', taskStatus: 'RUNNING'},
      success: true,
    }
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    const result = await command.run()

    expect(result).to.equal(moveIssueResult)
    expect(result.data.taskId).to.equal('117001')
  })

  it('passes a failed ApiResult through unchanged', async () => {
    moveIssueResult = {
      data: {issueId: '10001', key: 'PROJ-123', project: 'PROJ', reason: 'Jira rejected the move'},
      error: 'Move failed: Jira rejected the move',
      success: false,
    }
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    const result = await command.run()

    expect(result).to.equal(moveIssueResult)
    expect(result.success).to.be.false
  })

  it('collects every repeated --field into the fields map', async () => {
    const command = newCommand([
      'PROJ-123',
      '--project',
      'TGT',
      '--field',
      'customfield_10409=Steps',
      '--field',
      'labels=from-move',
    ])

    await command.run()

    expect(moveIssueCalls[0].options.fields).to.deep.equal({customfield_10409: 'Steps', labels: 'from-move'})
  })

  it('keeps everything after the first = in a field value', async () => {
    const command = newCommand(['PROJ-123', '--project', 'TGT', '--field', 'customfield_10409=Steps=reproduced'])

    await command.run()

    expect(moveIssueCalls[0].options.fields).to.deep.equal({customfield_10409: 'Steps=reproduced'})
  })

  it('reads an @<path> field value from the file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jira-move-'))
    try {
      const file = path.join(dir, 'steps.md')
      writeFileSync(file, 'Steps from a file')

      const command = newCommand(['PROJ-123', '--project', 'TGT', '--field', `customfield_10409=@${file}`])

      await command.run()

      expect(moveIssueCalls[0].options.fields).to.deep.equal({customfield_10409: 'Steps from a file'})
    } finally {
      rmSync(dir, {force: true, recursive: true})
    }
  })

  it('reads @- field values from piped stdin, sharing one read across repeats', async () => {
    const restore = mockStdin('piped ', 'text')
    try {
      const command = newCommand(['PROJ-123', '--project', 'TGT', '--field', 'customfield_10409=@-', '--field', 'notes=@-'])

      await command.run()

      expect(moveIssueCalls[0].options.fields).to.deep.equal({customfield_10409: 'piped text', notes: 'piped text'})
    } finally {
      restore()
    }
  })

  it('keeps a literal leading @ when escaped as @@', async () => {
    const command = newCommand(['PROJ-123', '--project', 'TGT', '--field', 'notes=@@handle this first'])

    await command.run()

    expect(moveIssueCalls[0].options.fields).to.deep.equal({notes: '@handle this first'})
  })

  it('forwards JSON-looking values as text for the API tier to parse', async () => {
    const command = newCommand(['PROJ-123', '--project', 'TGT', '--field', 'labels=["from-move"]'])

    await command.run()

    const {fields} = moveIssueCalls[0].options
    expect(fields.labels).to.be.a('string')
    expect(fields.labels).to.equal('["from-move"]')
  })

  it('logs nothing in default JSON mode', async () => {
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    expect(command.jsonEnabled()).to.be.true

    await command.run()

    expect(logOutput).to.deep.equal([])
  })

  it('logs toon output when --toon is given', async () => {
    const command = newCommand(['PROJ-123', '--project', 'TGT', '--toon'])

    expect(command.jsonEnabled()).to.be.false

    await command.run()

    expect(logOutput.length).to.be.greaterThan(0)
    expect(logOutput.join('\n')).to.include('moved')
  })

  it('errors without calling the client when auth config is missing', async () => {
    authResult = null
    let errorOutput: null | string = null
    const command = newCommand(['PROJ-123', '--project', 'TGT'])
    command.error = (message: string) => {
      errorOutput = message
      throw new Error(message)
    }

    await command.run().catch(() => {})

    expect(errorOutput).to.include('Missing authentication config')
    expect(moveIssueCalls).to.have.lengthOf(0)
  })

  it('exits 1 through _run() when the positional issueId is missing', async () => {
    process.exitCode = undefined
    const command = newCommand(['--project', 'TGT'])
    const restoreLog = silenceStdout()

    try {
      await command._run()

      expect(process.exitCode).to.equal(1)
      expect(moveIssueCalls).to.have.lengthOf(0)
      expect(logOutput.join('\n')).to.include('Missing 1 required arg')
    } finally {
      restoreLog()
    }
  })

  it('exits 1 through _run() when --project is missing', async () => {
    process.exitCode = undefined
    const command = newCommand(['PROJ-123'])
    const restoreLog = silenceStdout()

    try {
      await command._run()

      expect(process.exitCode).to.equal(1)
      expect(moveIssueCalls).to.have.lengthOf(0)
      expect(logOutput.join('\n')).to.include('Missing required flag project')
    } finally {
      restoreLog()
    }
  })

  it('exits 1 through _run() when the move reports failed', async () => {
    process.exitCode = undefined
    moveIssueResult = {data: {status: 'failed'}, error: 'Move failed: Jira rejected the move', success: false}
    const command = newCommand(['PROJ-123', '--project', 'TGT'])
    const restoreLog = silenceStdout()

    try {
      const result = await command._run()

      expect(result.success).to.be.false
      expect(process.exitCode).to.equal(1)
    } finally {
      restoreLog()
    }
  })

  for (const start of [undefined, 0]) {
    it(`leaves a ${String(start)} exit code untouched when a successful move returns through _run()`, async () => {
      process.exitCode = start
      const command = newCommand(['PROJ-123', '--project', 'TGT'])
      const restoreLog = silenceStdout()

      try {
        const result = await command._run()

        expect(result.success).to.be.true
        expect(process.exitCode).to.equal(start)
      } finally {
        restoreLog()
      }
    })
  }

  it('calls clearClients after a successful move', async () => {
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    await command.run()

    expect(clearClientsCalls).to.equal(1)
  })

  it('calls clearClients when the move reports an API failure', async () => {
    moveIssueResult = {error: 'Issue PROJ-123 is already in project TGT; nothing to move', success: false}
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    await command.run()

    expect(clearClientsCalls).to.equal(1)
  })

  it('calls clearClients when the move throws unexpectedly', async () => {
    moveIssueThrow = new Error('network went away')
    const command = newCommand(['PROJ-123', '--project', 'TGT'])

    await command.run().catch(() => {})

    expect(clearClientsCalls).to.equal(1)
  })
})
