import { projectInitials } from "./projectColor";
import { useProjectIcon } from "./projectIcon";
import styles from "./ProjectBadge.module.css";

/**
 * An avatar's content: the project's own icon (Change Project Icon…, `.idea/icon.svg`) when it has
 * one, else its initials. The avatar drops its colour behind an icon (`:has(> img)`).
 */
export function ProjectAvatar({ name, root }: { name: string; root: string | null | undefined }) {
  const icon = useProjectIcon(root);
  return icon ? <img className={styles.icon} src={icon} alt="" draggable={false} /> : <>{projectInitials(name)}</>;
}
