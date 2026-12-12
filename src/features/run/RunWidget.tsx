import { useRef, useState } from "react";
import clsx from "clsx";
import { BarButton, Icon, IconButton, Menu, Spinner, type MenuItem } from "@/ui";
import { executeAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { useTx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { configIcon } from "./configs";
import { cmakeConfigName } from "./cmake";
import { CMakeProfileChooser } from "./CMakeProfileChooser";
import { FlutterDeviceChooser } from "./FlutterDeviceChooser";
import { IosSimulatorChooser } from "./IosSimulatorChooser";
import { useRemoteLabel } from "./remote";
import { CURRENT_FILE, useRun, isLive } from "./store";
import { compoundTargets, selectedTarget } from "./sessionTargets";
import styles from "./Run.module.css";
import { useChromeIconSize } from "@/ui/density";

/** Title bar: configuration chooser, Run, and Rerun / Stop while running. */
export function RunWidget() {
  const iconSize = useChromeIconSize();
  const tx = useTx();
  const label = useRemoteLabel();
  const configs = useRun((s) => s.configs);
  const selectedId = useRun((s) => s.selectedId);
  const sessions = useRun((s) => s.sessions);
  const chooserOpen = useRun((s) => s.chooserOpen);
  const selected = configs.find((c) => c.id === selectedId);
  const selectedName = selected ? cmakeConfigName(selected, tx) : "";
  const currentFile = selectedId === CURRENT_FILE;
  const running = sessions.filter((s) => isLive(s));
  const compoundRunning = compoundTargets(selected, running);
  const target = selectedTarget(selectedId, running);
  const { active, showLoading, launch } = useLaunchFeedback(selectedId, target, compoundRunning);
  // A build (Build Project, or a CMake build configuration) runs in the Build window: Stop
  // reaches it too, as in CLion.
  const building = useContextKeys((s) => !!s["build.running"]);
  const count = running.length + (building ? 1 : 0);
  const stopping = running.some((s) => s.status === "stopping");
  const stop = () => void executeAction("run.stop", "widget");
  const targetStopping = running.some((s) => s.status === "stopping" && s.config.id === selectedId);
  const stopName = compoundRunning.length
    ? selected?.name
    : (target?.name ?? running[0]?.config.name ?? (building ? tx("Build") : undefined));
  const moreRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreItems: MenuItem[] = [
    { kind: "action", action: "run.runContext" },
    { kind: "separator" },
    { kind: "action", action: "run.editConfigs" },
    { kind: "action", action: "run.reloadConfigs" },
  ];

  return (
    <div className={styles.widget}>
      <CMakeProfileChooser />
      <FlutterDeviceChooser />
      <IosSimulatorChooser />
      <BarButton
        variant="title"
        className={styles.widgetChooser}
        tooltip={tx("Run Configurations")}
        shortcut={shortcutLabel("run.chooseConfig")}
        aria-haspopup="listbox"
        aria-expanded={chooserOpen}
        data-run-chooser=""
        data-toolbar-icon-dropdown={selected ? "" : undefined}
        onClick={() => void executeAction("run.chooseConfig", "select")}
      >
        {selected && (
          // IDEA: the configuration's type icon, with a status dot on its top-right corner while active.
          <span className={styles.widgetConfigIcon}>
            <Icon name={configIcon(selected)} size={16} />
            {active && !showLoading && <span className={styles.widgetStatusDot} aria-label="Running" role="img" />}
          </span>
        )}
        <span className={styles.widgetName} data-toolbar-label="">
          {selected
            ? label({ name: selectedName, target: selected.target })
            : tx(currentFile ? "Current File" : "Select Configuration")}
        </span>
        <Icon name="chevron-down" size={16} className={styles.widgetChevron} />
      </BarButton>
      <span className={styles.widgetButtons}>
        {showLoading ? (
          <span className={clsx(styles.widgetButton, styles.widgetLoading)}>
            <Spinner variant="spokes" size={iconSize - 2} label={tx("Starting…")} />
          </span>
        ) : active && !selected?.allowParallel ? (
          <IconButton
            icon="rerun-filled"
            size="large"
            iconSize={16}
            className={clsx(styles.widgetButton, styles.widgetFilled, styles.widgetFilledRun)}
            title={tx`Rerun '${selected?.name ?? target?.name ?? ""}'`}
            shortcut={shortcutLabel("run.run")}
            disabled={!!target && (!target.rerun || targetStopping)}
            onClick={() => void launch()}
          />
        ) : (
          <IconButton
            icon="run"
            size="large"
            iconSize={iconSize}
            className={clsx(styles.widgetButton, styles.widgetRun)}
            title={selected ? tx`Run '${selectedName}'` : currentFile ? "Run Current File" : "Run"}
            shortcut={shortcutLabel("run.run")}
            disabled={!selected && !currentFile}
            onClick={() => void launch()}
          />
        )}
        {count > 0 &&
          (stopping ? (
            // Between Stop and the exit: a spinner says the process is shutting down, and the
            // button kills it on the next click (IDEA's Stop turns into Kill process).
            <button
              type="button"
              className={clsx(styles.widgetButton, styles.widgetFilled, styles.widgetFilledStop, styles.widgetStopping)}
              title={tx`Kill process`}
              aria-label={tx`Kill process`}
              onClick={stop}
            >
              <Spinner size={14} />
            </button>
          ) : (
            // With several processes Stop lists them (IDEA); the badge says how many.
            <span className={styles.stopButton} data-run-stop="">
              <IconButton
                icon="stop-filled"
                size="large"
                iconSize={16}
                className={clsx(styles.widgetButton, styles.widgetFilled, styles.widgetFilledStop)}
                title={count === 1 ? tx`Stop '${stopName ?? ""}'` : tx`Stop (${count} running)`}
                shortcut={shortcutLabel("run.stop")}
                aria-haspopup={count > 1 ? "menu" : undefined}
                onClick={stop}
              />
              {count > 1 && (
                <span className={styles.stopCount} aria-hidden="true">
                  {count}
                </span>
              )}
            </span>
          ))}
        <IconButton
          ref={moreRef}
          icon="more"
          size="large"
          iconSize={iconSize}
          className={styles.widgetButton}
          title="More Actions"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((v) => !v)}
        />
        <Menu
          open={moreOpen}
          anchor={moreRef}
          items={moreItems}
          placement="bottom-end"
          onClose={() => setMoreOpen(false)}
        />
      </span>
    </div>
  );
}

/** Acknowledges widget clicks before a session exists; session state covers other entry points. */
function useLaunchFeedback(
  selectedId: string | null,
  target: ReturnType<typeof selectedTarget>,
  compoundRunning: ReturnType<typeof compoundTargets>,
) {
  const [pending, setPending] = useState<Array<string | null>>([]);
  const launching = useRef(new Set<string | null>());
  const starting =
    pending.includes(selectedId) ||
    target?.status === "starting" ||
    compoundRunning.some((session) => session.status === "starting");
  const stopping = target?.status === "stopping" || compoundRunning.some((session) => session.status === "stopping");
  const launch = async () => {
    if (launching.current.has(selectedId)) return;
    launching.current.add(selectedId);
    setPending((ids) => [...ids, selectedId]);
    try {
      await executeAction("run.run", "widget");
    } finally {
      launching.current.delete(selectedId);
      setPending((ids) => ids.filter((id) => id !== selectedId));
    }
  };
  const active = !!target || compoundRunning.length > 0;
  const showLoading = !stopping && starting;
  return { active, showLoading, launch };
}
