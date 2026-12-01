import {type ApiResult, createProfileManager, formatAsToon} from '@hesed/plugin-lib'
import {Args, Flags} from '@oclif/core'

import {BaseCommand} from '../../../base-command.js'
import {clearClients, moveIssue} from '../../../jira/jira-client.js'
import {parseKeyValuePairs} from '../../../utils.js'

export default class IssueMove extends BaseCommand {
  static override args = {
    issueId: Args.string({description: 'Issue ID or issue key to move', required: true}),
  }

  static override description =
    'Move an issue to another project via the bulk-move endpoint, optionally changing the issue type, mapping the current status to a target status, and supplying target-mandatory field values'

  static override examples = [
    '<%= config.bin %> <%= command.id %> PROJ-123 --project TGT',
    '<%= config.bin %> <%= command.id %> PROJ-123 --project TGT --issuetype Bug',
    '<%= config.bin %> <%= command.id %> PROJ-123 --project TGT --issuetype Bug --status Ready',
    '<%= config.bin %> <%= command.id %> PROJ-123 --project TGT --issuetype Bug --status Ready --field customfield_10409="Steps to reproduce…" --profile work',
    '<%= config.bin %> <%= command.id %> 10001 --project 10002 --field customfield_10409=@steps.md --field labels=\'["from-move"]\'',
    '<%= config.bin %> <%= command.id %> PROJ-123 --project TGT --issuetype 10003 --status 10021',
  ]

  static override flags = {
    field: Flags.string({
      description:
        'Target mandatory field in key=value format (repeatable). Values starting with { or [ are parsed as JSON. A value of @<path> is read from that file (@- for stdin; @@ for a literal @). Text and Markdown values are sent as ADF with retain:true',
      multiple: true,
      required: false,
      summary: 'Target mandatory field in key=value format',
    }),
    issuetype: Flags.string({
      description:
        'Target issue type ID or exact name, as offered by the destination project. Omitted, the source type is kept when the destination supports it',
      required: false,
    }),
    profile: Flags.string({char: 'p', description: 'Authentication profile name', required: false}),
    project: Flags.string({description: 'Destination project key or ID', required: true}),
    status: Flags.string({
      description:
        'Target status ID or exact name for the destination issue type; the current status is mapped to it within the move',
      required: false,
    }),
    toon: Flags.boolean({description: 'Format output as toon', required: false}),
  }

  public async run(): Promise<ApiResult> {
    const {args, flags} = await this.parse(IssueMove)
    const {loadAuthConfig} = createProfileManager(this.config, flags.profile, 'jira-config.json')
    const auth = await loadAuthConfig()
    if (!auth) {
      this.error(`Missing authentication config.`)
    }

    const fields = await parseKeyValuePairs(flags.field)

    let result: ApiResult
    try {
      result = await moveIssue(auth, args.issueId, {
        fields,
        issuetype: flags.issuetype,
        project: flags.project,
        status: flags.status,
      })
    } finally {
      clearClients()
    }

    if (flags.toon) {
      this.log(formatAsToon(result))
    }

    return result
  }
}
