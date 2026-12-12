import clsx from "clsx";
import { Icon } from "@/ui";
import { projectInitials } from "./projectColor";
import { useProjectIcon } from "./projectIcon";
import styles from "./ProjectBadge.module.css";

/** Accent server badge overlaid on the bottom-right corner of a remote project's avatar. */
export function RemoteProjectCorner({ className }: { className?: string }) {
  return (
    <i className={clsx(styles.remoteCorner, className)} aria-hidden="true">
      <Icon name="remote" size={8} />
    </i>
  );
}

/**
 * An avatar's content: the project's own icon (Change Project Icon…, `.idea/icon.svg`) when it has
 * one, else its initials. The avatar drops its colour behind an icon (`:has(> img)`).
 */
export function ProjectAvatar({ name, root }: { name: string; root: string | null | undefined }) {
  const icon = useProjectIcon(root);
  return icon ? <img className={styles.icon} src={icon} alt="" draggable={false} /> : <>{projectInitials(name)}</>;
}
