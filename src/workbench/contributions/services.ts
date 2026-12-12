import type { ComponentType } from "react";
import { notifyEach } from "@/platform/listeners";
import type { MenuItem } from "@/ui/Menu";
import type { TreeReorder } from "@/ui/Tree";
import { create } from "zustand";
import { toolWindowService } from "./shellServices";

/**
 * A view in the Services tool window (IDEA's Services: Docker, HTTP requests,
 * database consoles…), one header tab each.
 */
export interface ServiceViewContribution {
  id: string;
  title: string;
  icon: string;
  /** Tab order; lower first. */
  order?: number;
  component: ComponentType;
  /** Extra Services header controls while this view is selected. */
  headerActions?: ComponentType;
  /** Listed only once shown with `showServiceView` (a request ran…), like `stripe: "onUse"`. */
  onUse?: boolean;
}

/** A node of the Services tree; `key` is unique across providers (prefix it with the provider id). */
export interface ServiceTreeItem {
  key: string;
  label: string;
  icon: string;
  /** Grey text after the label (status, counts…). */
  detail?: string;
  /** Greyed label (stopped, not running). */
  dim?: boolean;
  /** Expanded the first time the node appears. */
  expanded?: boolean;
  /** Shows an expander before its children are known (the provider's `expand` loads them). */
  expandable?: boolean;
  /** Undefined for leaves. */
  children?: ServiceTreeItem[];
}

/** A toolbar button the Services tree shows for the selected node. */
export interface ServiceItemAction {
  id: string;
  title: string;
  icon: string;
  shortcut?: string;
  tone?: "default" | "danger";
  disabled?: boolean;
  run(): void;
}

/**
 * Top-level nodes of the Services tree (IDEA's ServiceViewContributor): Docker
 * connections, run configurations… Each provider owns its nodes' toolbar,
 * context menu and detail pane, and adds entries to the "Add Service" menu.
 */
export interface ServiceProviderContribution {
  id: string;
  /** Root order; lower first. */
  order?: number;
  /** React hook: this provider's root nodes (none: nothing shown). */
  useRoots(): ServiceTreeItem[];
  /** Keeps the provider's data live while the tree is shown; returns a disposer. */
  watch?(): () => void;
  /** Toolbar buttons for a selected node of this provider. */
  actions?(item: ServiceTreeItem): ServiceItemAction[];
  /** Inline quick-action buttons shown directly on a tree row. */
  rowActions?(item: ServiceTreeItem): ServiceItemAction[];
  menu?(item: ServiceTreeItem): MenuItem[];
  /** The service a node stands for, as other contributors see it (plugins' Services menus); null for groups. */
  context?(item: ServiceTreeItem): ServiceContext | null;
  /** Double click / Enter. */
  activate?(item: ServiceTreeItem): void;
  /** Jump to Source (F4 / ⌘↓); a provider without it activates the node instead. */
  jumpToSource?(item: ServiceTreeItem): void;
  /** A node of this provider became the lead selection. */
  select?(item: ServiceTreeItem): void;
  /** A node of this provider was expanded or collapsed. */
  expand?(item: ServiceTreeItem, expanded: boolean): void;
  /** Right pane for a selected node. */
  detail?: ComponentType<{ item: ServiceTreeItem }>;
  /** Status line above the tree (a long operation in progress…); renders null when idle. */
  banner?: ComponentType;
  /** Entries of the "Add Service" (+, ⌘N) menu. */
  addMenu?(): MenuItem[];
  /** Optional sibling display ordering; does not move services between groups. */
  reorder?: TreeReorder<ServiceTreeItem>;
}

/** A selected Services node as contributors outside its provider see it. */
export interface ServiceContext {
  /** The provider's id: `run`, `docker`. */
  provider: string;
  /** Stable within the provider: a run configuration's id, a container's id. */
  id: string;
  /** `spring-boot`, `application`, … (a run configuration's kind), `docker-container`. */
  kind: string;
  name: string;
  running: boolean;
  /** When a run configuration backs the service. */
  runConfigurationId?: string;
}

/**
 * Entries other features add to the Services tree's context menu and toolbar for the
 * selected services (all of which have a {@link ServiceContext}).
 */
export interface ServiceSelectionContribution {
  id: string;
  menu?(services: ServiceContext[]): MenuItem[];
  actions?(services: ServiceContext[]): ServiceItemAction[];
}

const serviceSelectionItems = new Map<string, ServiceSelectionContribution>();

export function registerServiceSelectionItems(c: ServiceSelectionContribution): () => void {
  serviceSelectionItems.set(c.id, c);
  return () => {
    if (serviceSelectionItems.get(c.id) === c) serviceSelectionItems.delete(c.id);
  };
}

export function serviceSelectionContributions(): ServiceSelectionContribution[] {
  return [...serviceSelectionItems.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export const useServiceProviders = create<{ providers: Map<string, ServiceProviderContribution> }>(() => ({
  providers: new Map(),
}));

export function registerServiceProvider(p: ServiceProviderContribution): () => void {
  useServiceProviders.setState((s) => ({ providers: new Map(s.providers).set(p.id, p) }));
  return () =>
    useServiceProviders.setState((s) => {
      if (s.providers.get(p.id) !== p) return s;
      const providers = new Map(s.providers);
      providers.delete(p.id);
      return { providers };
    });
}

export function serviceProviders(map = useServiceProviders.getState().providers): ServiceProviderContribution[] {
  return [...map.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

/** The Services tool window, which hosts the service views. */
export const SERVICES_WINDOW = "services";
export const useActiveServiceView = create<{ active: string | null; used: ReadonlySet<string> }>(() => ({
  active: null,
  used: new Set(),
}));

/** Selects a service view and opens the Services tool window. */
export function showServiceView(id: string, focus = false) {
  useActiveServiceView.setState((s) => ({ active: id, used: s.used.has(id) ? s.used : new Set(s.used).add(id) }));
  toolWindowService().show(SERVICES_WINDOW, focus);
}

export interface ServicesActionOptions {
  /** When true, returns false if no matching action is enabled (allowing global fallbacks). */
  onlyEnabled?: boolean;
}

/** Runs toolbar/context actions on the current Services tree selection, provided by the services feature. */
export interface ServicesActionService {
  trigger(ids: readonly string[], options?: ServicesActionOptions): boolean;
}

let servicesActionServiceImpl: ServicesActionService | undefined;
export const provideServicesActionService = (s: ServicesActionService | undefined) =>
  void (servicesActionServiceImpl = s);
export const maybeServicesActionService = (): ServicesActionService | undefined => servicesActionServiceImpl;

// ---------------------------------------------------------------------------
// Project endpoints supplied by framework features for request-path search.

export interface EndpointEntry {
  /** `GET`, `POST`, … */
  method: string;
  framework?: string;
  handler?: string;
  /** Class-level and method-level mapping joined; `{var}` kept. */
  url: string;
  controller: string;
  methodName: string;
  path: string;
  rel: string;
  line: number;
  col: number;
}

export interface EndpointProvider {
  id: string;
  endpoints(root: string): Promise<EndpointEntry[]>;
}

const endpointProviders = new Map<string, EndpointProvider>();
const endpointListeners = new Set<() => void>();
export function onEndpointsChanged(listener: () => void): () => void {
  endpointListeners.add(listener);
  return () => {
    endpointListeners.delete(listener);
  };
}
/** Endpoints a provider reports may have changed: `onEndpointsChanged` listeners ask again. */
export function endpointsChanged() {
  notifyEach(endpointListeners, (listener) => listener(), "endpoints changed");
}

export function registerEndpointProvider(p: EndpointProvider): () => void {
  endpointProviders.set(p.id, p);
  endpointsChanged();
  return () => {
    if (endpointProviders.get(p.id) === p) {
      endpointProviders.delete(p.id);
      endpointsChanged();
    }
  };
}

/** Endpoints of every provider, or of those `provider` accepts (by provider id). */
export async function searchEndpoints(
  root: string | null,
  provider: (id: string) => boolean = () => true,
): Promise<EndpointEntry[]> {
  if (!root) return [];
  const results = await Promise.allSettled(
    [...endpointProviders.values()].filter((p) => provider(p.id)).map(async (p) => p.endpoints(root)),
  );
  return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
}

/**
 * The Services tool window's badge: how many of its listed services are running.
 * The run provider (another feature) keeps it current; `null` hides the badge.
 */
export const useServicesRunningCount = create<{ count: number | null }>(() => ({ count: null }));
