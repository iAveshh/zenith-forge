import { agentModelCmd } from './agent-model.js';
import { ConfigError } from '../config/load.js';
import { checkpointCheck, checkpointConfirm, checkpointRecord, checkpointDrop, checkpointSmallDeploy, checkpointStops } from './checkpoint.js';
import { Blocked, UsageError } from './context.js';
import { costRecord, costShow, factsCmd } from './facts.js';
import { deployCmd } from './deploy.js';
import { deployGateCmd } from './deploy-gate.js';
import { deployWaitingCmd } from './deploy-waiting.js';
import { staleLabelsCmd } from './stale-labels.js';
import { stampCmd } from './stamp.js';
import { docTimesCmd } from './doc-times.js';
import { settleCmd } from './settle.js';
import { installCmd } from './install.js';
import { profileAddCmd } from './profile.js';
import { hookPreCommit, hookPreDeploy, hookStop } from './hook.js';
import { evidenceInit, evidenceRaiseTier, evidenceVerify, evidenceWrite } from './evidence.js';
import { prBodyCmd } from './pr-body.js';
import { harnessArgsCmd } from './harness-args.js';
import { reviewAnswerRound, reviewAnswers, reviewBurst, reviewDecisions, reviewE2e, reviewFacts, reviewFixNoop, reviewHttp, reviewIntegrity, reviewOwn, reviewPaused, reviewPost, reviewRecord, reviewReplies, reviewRestart, reviewScreenshot, reviewSecondLook, reviewWaiting } from './review.js';
import { runCmd } from './run.js';
import { runFormatCmd } from './run-format.js';
import { runTestsCmd } from './run-tests.js';
import { signInCheckCmd } from './sign-in-check.js';
import { classify, nextStageCmd, validateConfig } from './stage.js';
import { thirdPartyCheck } from './third-party.js';
import { gateCmd, ticketBuild, ticketChanged, ticketGuard, ticketJiraId, ticketSnapshot, ticketStarter } from './ticket.js';
import { SUBCOMMANDS } from './subcommands.js';
import { commandClassify, commandDoneCmd, commandPending, commandPeople } from './command.js';
import { numbersDeployCommand, numbersNoteCommand } from './numbers.js';
import { updateDone, updateMergedNote, updateRoadNote, updatePlan, updateResolveCheck, updateResolveLeft } from './update.js';
import { jiraCheck, jiraReport } from './jira.js';
import { alertsCommand, alertsFetch, alertsGate, alertsWrite } from './alerts.js';
import { lineProofCmd, lineStepCmd, lineWantedCmd } from './line.js';
import { ciResultsCmd, ciWaitCmd } from './ci.js';
import { netLine, netOwn, netProxy, netReport, netSelfcheck } from './net.js';
import { settingsCmd } from './settings.js';
import { usageLimitCmd } from './usage-limit.js';
import { agentSummaryCmd } from './agent-summary.js';
import { sayCmd } from './say.js';
import { deployNoteCmd, verifyNoteCmd } from './stop-notes.js';
import { scanCoveredCmd, scanInstall, scanRun, scanStartFix } from './scan.js';
import { checksRun, checksStartFix } from './checks.js';

type Handler = (argv: string[]) => Promise<number>;

const HANDLERS: Record<(typeof SUBCOMMANDS)[number], Handler> = {
  'agent-summary': agentSummaryCmd,
  say: sayCmd,
  'verify-note': verifyNoteCmd,
  'deploy-note': deployNoteCmd,
  'validate-config': validateConfig,
  classify,
  'next-stage': nextStageCmd,
  'evidence init': evidenceInit,
  'evidence write': evidenceWrite,
  'evidence verify': evidenceVerify,
  'evidence raise-tier': evidenceRaiseTier,
  'checkpoint record': checkpointRecord,
  'checkpoint check': checkpointCheck,
  'checkpoint drop': checkpointDrop,
  'checkpoint small-deploy': checkpointSmallDeploy,
  'checkpoint confirm': checkpointConfirm,
  'checkpoint stops': checkpointStops,
  deploy: deployCmd,
  'hook stop': hookStop,
  'hook pre-deploy': hookPreDeploy,
  'hook pre-commit': hookPreCommit,
  facts: factsCmd,
  'cost record': costRecord,
  'cost show': costShow,
  'third-party check': thirdPartyCheck,
  install: installCmd,
  'profile add': profileAddCmd,
  'run-tests': runTestsCmd,
  'run-format': runFormatCmd,
  'deploy-gate': deployGateCmd,
  'deploy-waiting': (argv: string[]) => deployWaitingCmd(argv),
  'stale-labels': (argv: string[]) => staleLabelsCmd(argv),
  stamp: (argv: string[]) => stampCmd(argv),
  'doc-times': (argv: string[]) => docTimesCmd(argv),
  settle: (argv: string[]) => settleCmd(argv),
  'sign-in-check': signInCheckCmd,
  'agent-model': agentModelCmd,
  run: runCmd,
  'pr-body': prBodyCmd,
  'review record': reviewRecord,
  'review answer-round': reviewAnswerRound,
  'review replies': reviewReplies,
  'review decisions': reviewDecisions,
  'review post': (argv: string[]) => reviewPost(argv),
  'harness-args': harnessArgsCmd,
  'review e2e': (argv: string[]) => reviewE2e(argv),
  'review http': (argv: string[]) => reviewHttp(argv),
  'review screenshot': (argv: string[]) => reviewScreenshot(argv),
  'review burst': (argv: string[]) => reviewBurst(argv),
  'review paused': (argv: string[]) => reviewPaused(argv),
  'review waiting': (argv: string[]) => reviewWaiting(argv),
  'review restart': (argv: string[]) => reviewRestart(argv),
  'review own': reviewOwn,
  'review answers': (argv: string[]) => reviewAnswers(argv),
  'review fix-noop': reviewFixNoop,
  'review facts': reviewFacts,
  'review second-look': reviewSecondLook,
  'review integrity': reviewIntegrity,
  'ticket build': ticketBuild,
  'ticket snapshot': ticketSnapshot,
  'ticket changed': ticketChanged,
  'ticket jira-id': ticketJiraId,
  'ticket guard': ticketGuard,
  'ticket starter': ticketStarter,
  gate: gateCmd,
  'command classify': commandClassify,
  'command people': commandPeople,
  'command pending': commandPending,
  'command done': commandDoneCmd,
  'update plan': updatePlan,
  'update done': updateDone,
  'update resolve-check': updateResolveCheck,
  'update resolve-left': updateResolveLeft,
  'update merged-note': updateMergedNote,
  'update road-note': updateRoadNote,
  'numbers note': numbersNoteCommand,
  'numbers deploy': numbersDeployCommand,
  'line step': (argv: string[]) => lineStepCmd(argv),
  'line wanted': (argv: string[]) => lineWantedCmd(argv),
  'line proof': (argv: string[]) => lineProofCmd(argv),
  'jira report': (argv: string[]) => jiraReport(argv),
  'jira check': (argv: string[]) => jiraCheck(argv),
  'alerts gate': (argv: string[]) => alertsGate(argv),
  'alerts command': (argv: string[]) => alertsCommand(argv),
  'alerts fetch': (argv: string[]) => alertsFetch(argv),
  'alerts write': (argv: string[]) => alertsWrite(argv),
  'ci wait': (argv: string[]) => ciWaitCmd(argv),
  'ci results': (argv: string[]) => ciResultsCmd(argv),
  'net proxy': netProxy,
  'net selfcheck': netSelfcheck,
  'net report': netReport,
  'net line': netLine,
  'net own': netOwn,
  settings: settingsCmd,
  'usage-limit': usageLimitCmd,
  'scan install': scanInstall,
  'scan run': scanRun,
  'scan covered': scanCoveredCmd,
  'scan start-fix': scanStartFix,
  'checks run': (argv: string[]) => checksRun(argv),
  'checks start-fix': checksStartFix,
};

export async function main(argv: string[]): Promise<number> {
  try {
    const sub = SUBCOMMANDS.find((s) => {
      const parts = s.split(' ');
      return parts.every((p, i) => argv[i] === p);
    });
    if (!sub) throw new UsageError(`usage: zforge <${SUBCOMMANDS.join('|')}> [options]`);
    return await HANDLERS[sub](argv.slice(sub.split(' ').length));
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`usage error: ${e.message}\n`);
      return 2;
    }
    if (e instanceof Blocked) {
      process.stderr.write(e.lines.length ? e.lines.join('\n') + '\n' : `${e.message}\n`);
      process.stdout.write(JSON.stringify({ ok: false, reasons: e.lines.length ? e.lines : [e.message] }) + '\n');
      return 1;
    }
    process.stderr.write(`${e instanceof ConfigError ? '' : 'error: '}${(e as Error).message}\n`);
    return 1;
  }
}

