"use client";

import { useEffect, useReducer, useRef, useState } from "react";
import { type DigestState, validDate } from "./digest-state";

const activePoll = 700;
const retryPoll = 4_000;
const idlePoll = 15_000;

interface ViewState {
  data: DigestState | null;
  selected: string;
  phase: "idle" | "submitting" | "accepted";
  startedAt: number | null;
  slow: boolean;
  loadError: boolean;
  actionError: string;
  finished: boolean;
}

type ViewAction =
  | { type: "loaded"; data: DigestState; selected: string; time: number }
  | { type: "disconnected" }
  | { type: "start"; time: number }
  | { type: "sent"; error: string };

function updateView(view: ViewState, action: ViewAction): ViewState {
  switch (action.type) {
    case "loaded": {
      const { data, time, selected } = action;
      const running = data.run.status === "running";
      const submitting = view.phase === "submitting";
      const startedAt = running ? view.startedAt ?? time : submitting ? view.startedAt : null;
      const finished = view.data
        ? view.data.run.generation !== data.run.generation
        : view.phase === "accepted";
      return {
        ...view,
        data,
        selected,
        phase: submitting ? "submitting" : "idle",
        startedAt,
        slow: startedAt !== null && time - startedAt > 12_000,
        loadError: false,
        finished: !running && (finished || view.finished),
      };
    }
    case "disconnected":
      return { ...view, loadError: true };
    case "start":
      return {
        ...view,
        phase: "submitting",
        startedAt: action.time,
        slow: false,
        actionError: "",
        finished: false,
      };
    case "sent":
      return { ...view, phase: action.error ? "idle" : "accepted", actionError: action.error };
  }
}

function statusMessage(view: ViewState, updating: boolean): string {
  if (view.loadError) {
    return view.data
      ? "Не удалось обновить страницу. Последний загруженный выпуск доступен ниже."
      : "Не удалось загрузить дайджест. Повторяем подключение.";
  }
  if (updating) {
    return view.slow
      ? "Сбор занимает больше времени. Можно продолжать читать выпуск."
      : "Проверяем источники и готовим выжимку…";
  }
  if (view.data?.run.status === "error") return "Обновление прервалось. Попробуйте запустить его снова.";
  return view.actionError || (view.finished ? "Сбор завершён." : "");
}

export function useDigest(initialDate: string) {
  const [date, setDate] = useState(initialDate);
  const [revision, retry] = useReducer((current: number) => current + 1, 0);
  const [view, dispatch] = useReducer(updateView, {
    data: null, selected: initialDate, phase: "idle", startedAt: null, slow: false,
    loadError: false, actionError: "", finished: false,
  });
  const polling = useRef<AbortController | null>(null);
  const posting = useRef(false);
  const updating = view.phase !== "idle" || view.data?.run.status === "running";

  useEffect(() => {
    const controller = new AbortController();
    polling.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    const query = date ? `?date=${encodeURIComponent(date)}` : "";

    async function poll() {
      let delay = idlePoll;
      try {
        const response = await fetch(`/api/state${query}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Cannot read the issue");
        const data: DigestState = await response.json();
        if (controller.signal.aborted) return;
        delay = data.run.status === "running" ? activePoll : idlePoll;
        dispatch({ type: "loaded", data, selected: date, time: Date.now() });
      } catch {
        if (controller.signal.aborted) return;
        delay = retryPoll;
        dispatch({ type: "disconnected" });
      }
      timer = setTimeout(poll, delay);
    }

    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [date, revision]);

  useEffect(() => {
    function onPopState() {
      const dates = new URLSearchParams(location.search).getAll("date");
      const selected = validDate(dates.length === 1 ? dates[0] : null);
      if (selected === date) return;
      polling.current?.abort();
      setDate(selected);
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [date]);

  function chooseDate(selected: string) {
    if (selected === date) return;
    polling.current?.abort();
    const url = new URL(location.href);
    if (selected) url.searchParams.set("date", selected);
    else url.searchParams.delete("date");
    history.pushState(null, "", url);
    setDate(selected);
  }

  async function startRun() {
    if (updating || posting.current) return;
    posting.current = true;
    dispatch({ type: "start", time: Date.now() });
    let error = "";
    try {
      const response = await fetch("/api/runs", { method: "POST" });
      if (response.status !== 202 && response.status !== 409) {
        const body: { error?: string } = await response.json();
        error = body.error || "Не удалось запустить обновление.";
      }
    } catch {
      error = "Не удалось запустить обновление. Проверьте подключение и повторите.";
    } finally {
      posting.current = false;
      polling.current?.abort();
      dispatch({ type: "sent", error });
      retry();
    }
  }

  return {
    date, chooseDate, view, updating, startRun,
    message: statusMessage(view, updating),
  };
}
