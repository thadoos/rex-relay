import type { ElementTable } from "claude-code";
import type { CatchUp, Status, View, Worker } from "../types";
import { boardRows, listedReports, STATUS_LOOK } from "./reports";

export type { CatchUp, View } from "../types";

export const HOME_VIEW: View = { screen: "board", worker: "", report: "", section: 0, showAll: false, history: false };

export type Actions = {
  openWorker(name: string): unknown;
  page(step: number): unknown;
  back(): unknown;
  toggleAll(): unknown;
  toggleHistory(): unknown;
  clearUpdates(): unknown;
  draft(name: string, text: string): void;
  send(name: string, text: string): unknown;
  done(name: string): unknown;
};

type Model = { workers: Worker[]; view: View; catchUp: CatchUp; error: string; inputKey: string; draft(name: string): string };

const UNDRAWABLE = /[^\P{Cc}\t\n]/gu;

export const drawable = (text: string) => text.replace(UNDRAWABLE, "").slice(0, 90000);

export function drawPanel({ Box, Text, Markdown, Input, Button }: ElementTable, model: Model, actions: Actions) {
  const { workers, view, catchUp } = model;

  const replyTo = (name: string) => (
    <Box flexDirection="column">
      {model.error !== "" && <Text color="red">{model.error}</Text>}
      <Text bold>{`Reply to ${name}:`}</Text>
      <Input
        key={model.inputKey}
        placeholder="Answers everything queued"
        submitLabel="send"
        rows={8}
        value={model.draft(name)}
        onInput={(text) => actions.draft(name, text)}
        onSubmit={(text) => actions.send(name, text)}
      />
    </Box>
  );

  const pager = (
    <Box flexDirection="row" gap={1}>
      <Button key="prev" label="Prev" hotkey="p" onPress={() => actions.page(-1)} />
      <Button key="next" label="Next" hotkey="n" onPress={() => actions.page(1)} />
      <Button key="back" label="Back" hotkey="b" onPress={() => actions.back()} />
    </Box>
  );

  if (view.screen === "catchup") {
    const section = catchUp.sections[view.section];
    if (section) {
      const worker = workers.find((one) => one.name === section.worker);
      const later = worker?.reports.filter((report) => report.at > catchUp.at).length ?? 0;
      return (
        <Box flexDirection="column">
          <Text bold color="cyan">{`Catch-up: ${section.worker}`}</Text>
          <Text dimColor>{`${view.section + 1} of ${catchUp.sections.length}${later ? ` - ${later} new since this summary` : ""}`}</Text>
          <Box flexDirection="column" overflowY="scroll">
            <Markdown text={drawable(section.text)} />
          </Box>
          {replyTo(section.worker)}
          {pager}
          <Button key="originals" label="Originals" onPress={() => actions.openWorker(section.worker)} />
        </Box>
      );
    }
  }

  if (view.screen === "worker") {
    const worker = workers.find((one) => one.name === view.worker);
    if (worker) {
      const listed = listedReports(worker, view.history);
      const report = listed.find((one) => one.id === view.report) ?? listed[0];
      const controls = (
        <Box flexDirection="row" gap={1}>
          <Button key="history" label={view.history ? "Needs you only" : "History"} onPress={() => actions.toggleHistory()} />
          <Button key="done" label={`Done with ${worker.name}`} onPress={() => actions.done(worker.name)} />
        </Box>
      );
      if (!report) {
        return (
          <Box flexDirection="column">
            <Text dimColor>{`Nothing needs you from ${worker.name}.`}</Text>
            {replyTo(worker.name)}
            <Button key="back" label="Back" hotkey="b" onPress={() => actions.back()} />
            {controls}
          </Box>
        );
      }
      const state = report.resolved ? "resolved" : report.state === "done" ? "done" : report.state === "failed" ? "failed" : "needs you";
      return (
        <Box flexDirection="column">
          <Text bold color="cyan">{`[${worker.name}] ${report.title}`}</Text>
          <Text dimColor>{`${listed.indexOf(report) + 1} of ${listed.length} - ${state}`}</Text>
          <Box flexDirection="column" overflowY="scroll">
            <Markdown text={drawable(report.body)} />
          </Box>
          {replyTo(worker.name)}
          {pager}
          {controls}
        </Box>
      );
    }
  }

  const rows = boardRows(workers);
  const shown = view.showAll ? rows : rows.filter((row) => row.status !== "quiet");
  const groups = (Object.keys(STATUS_LOOK) as Status[])
    .map((status) => ({ status, members: shown.filter((row) => row.status === status) }))
    .filter((group) => group.members.length > 0);
  return (
    <Box flexDirection="column" gap={1}>
      {shown.length === 0 && <Text dimColor>Nothing needs you.</Text>}
      {groups.map(({ status, members }) => {
        const look = STATUS_LOOK[status];
        return (
          <Box flexDirection="column">
            <Text bold color={look.color}>{`${look.label} (${members.length})`}</Text>
            {members.map((row) => (
              <Box flexDirection="column">
                <Box flexDirection="row">
                  <Text color={look.color}>{`${look.symbol} `}</Text>
                  <Button key={`row-${row.name}`} plain label={row.name} onPress={() => actions.openWorker(row.name)} />
                </Box>
                {row.summary !== "" && (
                  <Box paddingLeft={2}>
                    <Text dimColor>{row.summary}</Text>
                  </Box>
                )}
              </Box>
            ))}
          </Box>
        );
      })}
      <Box flexDirection="row" gap={1}>
        {rows.some((row) => row.status === "done") && <Button key="clear" label="Clear updates" onPress={() => actions.clearUpdates()} />}
        {rows.some((row) => row.status === "quiet") && <Button key="all" label={view.showAll ? "Hide quiet" : "Show all"} onPress={() => actions.toggleAll()} />}
      </Box>
    </Box>
  );
}
