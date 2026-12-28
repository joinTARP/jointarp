import type { MapEdit } from "@shared/map-vertex";

export interface MapEditHistory {
  readonly past: readonly MapEdit[];
  readonly future: readonly MapEdit[];
}

export function pushMapEdit(history: MapEditHistory, edit: MapEdit): MapEditHistory {
  return { past: [...history.past, edit], future: [] };
}

export function undoMapEdit(history: MapEditHistory): MapEditHistory {
  if (history.past.length === 0) return history;
  return {
    past: history.past.slice(0, -1),
    future: [history.past.at(-1)!, ...history.future],
  };
}

export function redoMapEdit(history: MapEditHistory): MapEditHistory {
  const edit = history.future[0];
  if (!edit) return history;
  return { past: [...history.past, edit], future: history.future.slice(1) };
}
