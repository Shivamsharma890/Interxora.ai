import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import CameraMonitor from "../components/CameraMonitor";
import Report from "../components/Report";
import SpeechInput, { EMPTY_SPEECH_METRICS, countWords } from "../components/SpeechInput";
import {
  Alert,
  AppHeader,
  Button,
  Card,
  Icon,
  Logo,
  PageLoader,
  Pill,
  Spinner,
  cx,
  formatClock,
} from "../components/ui";
import {
  completeInterview,
  getInterview,
  getKnowledgeSources,
  getQuestions,
  getResult,
  startInterview,
  submitAnswer,
} from "../services/api";

const SOURCE_LABELS = {
  resume: "Resume",
  job_description: "Job description",
  interview_preferences: "Preferences",
};

export function toSpeechPayload(metrics) {
  return {
    speaking_duration_seconds: metrics.speakingDurationSeconds,
    response_duration_seconds: metrics.responseDurationSeconds,
    word_count: metrics.wordCount,
    wpm: metrics.wpm,
    pause_duration_seconds: metrics.pauseDurationSeconds,
    filler_word_count: metrics.fillerWordCount,
  };
}

export function remainingSeconds(interview, now = Date.now()) {
  const limit = Number(interview?.time_limit || 0) * 60;
  if (limit <= 0 || !interview?.started_at) return null;
  const started = new Date(interview.started_at).getTime();
  if (Number.isNaN(started)) return null;
  return Math.max(0, limit - Math.floor((now - started) / 1000));
}

export default function Session() {
  const { id } = useParams();
  const navigate = useNavigate();

  const sessionMode =
    localStorage.getItem(`interxora_mode_${id}`) === "practice" ? "practice" : "live";
  const speechLanguage = localStorage.getItem(`interxora_lang_${id}`) || "en-US";
  const live = sessionMode === "live";

  const [phase, setPhase] = useState("loading");
  const [interview, setInterview] = useState(null);
  const [sources, setSources] = useState([]);
  const [questions, setQuestions] = useState([]);
  const [answer, setAnswer] = useState("");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [timeLeft, setTimeLeft] = useState(null);
  const [resetKey, setResetKey] = useState(0);
  const [confirmFinish, setConfirmFinish] = useState(false);

  const metricsRef = useRef(EMPTY_SPEECH_METRICS);
  const finishingRef = useRef(false);

  const question = questions[questions.length - 1];
  const draftKey = question ? `interxora_draft_${id}_${question.id}` : null;

  const loadResult = useCallback(async () => {
    setPhase("report");
    setError("");
    try {
      setResult(await getResult(id));
    } catch (err) {
      setError(err.message || "Unable to load the interview report.");
    }
  }, [id]);

  const loadRoom = useCallback(
    async (current) => {
      const list = await getQuestions(id);
      setQuestions(list);
      setInterview(current);
      setPhase("room");
    },
    [id],
  );

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const current = await getInterview(id);
        if (cancelled) return;
        setInterview(current);

        if (current.status === "completed") {
          await loadResult();
        } else if (current.status === "started") {
          await loadRoom(current);
        } else {
          getKnowledgeSources()
            .then(
              (list) =>
                !cancelled && setSources(list.filter((item) => item.interview_id === Number(id))),
            )
            .catch(() => {});
          setPhase("lobby");
        }
      } catch (err) {
        if (!cancelled) {
          setError(err.message || "Unable to load this interview.");
          setPhase("error");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [id, loadResult, loadRoom]);

  useEffect(() => {
    if (!draftKey) return;
    setAnswer(localStorage.getItem(draftKey) || "");
  }, [draftKey]);

  useEffect(() => {
    if (!draftKey) return undefined;
    const timer = setTimeout(() => {
      if (answer.trim()) localStorage.setItem(draftKey, answer);
      else localStorage.removeItem(draftKey);
    }, 400);
    return () => clearTimeout(timer);
  }, [answer, draftKey]);

  const resetAnswer = useCallback(() => {
    setAnswer("");
    metricsRef.current = EMPTY_SPEECH_METRICS;
    setResetKey((value) => value + 1);
  }, []);

  const send = useCallback(async () => {
    const metrics = metricsRef.current;
    const spoken = live && metrics.spoken;

    return submitAnswer(id, {
      question_id: question.id,
      answer_text: answer.trim(),
      response_mode: spoken ? "live" : "practice",
      speech_metrics: spoken ? toSpeechPayload(metrics) : null,
    });
  }, [answer, id, live, question]);

  const handleBegin = async () => {
    setError("");
    setBusy("Your interviewer is preparing the first question");
    try {
      const started = await startInterview(id);
      await loadRoom(started);
    } catch (err) {
      setError(err.message || "Unable to start the interview.");
    } finally {
      setBusy("");
    }
  };

  const handleSubmit = async () => {
    if (busy || !answer.trim() || !question) return;

    setError("");
    setBusy("Evaluating your answer and preparing the next question");
    try {
      const data = await send();
      if (draftKey) localStorage.removeItem(draftKey);

      if (data.completed) {
        await loadResult();
        return;
      }

      setQuestions((current) => [...current, data.next_question]);
      resetAnswer();
    } catch (err) {
      setError(err.message || "Unable to submit your answer.");
    } finally {
      setBusy("");
    }
  };

  const finish = useCallback(
    async (message) => {
      if (finishingRef.current) return;
      finishingRef.current = true;
      setConfirmFinish(false);
      setError("");
      setBusy(message);

      try {
        if (question && answer.trim()) {
          const data = await send();
          if (data.completed) {
            await loadResult();
            return;
          }
        }
        await completeInterview(id);
        await loadResult();
      } catch (err) {
        finishingRef.current = false;
        setError(err.message || "The interview could not be finalised. Please try again.");
      } finally {
        setBusy("");
      }
    },
    [answer, id, loadResult, question, send],
  );

  const finishRef = useRef(finish);
  const interviewRef = useRef(interview);

  useEffect(() => {
    finishRef.current = finish;
    interviewRef.current = interview;
  });

  useEffect(() => {
    if (phase !== "room") return undefined;

    const tick = () => {
      const left = remainingSeconds(interviewRef.current);
      setTimeLeft(left);
      if (left === 0) finishRef.current("Time is up. Building your report");
    };

    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [phase]);

  useEffect(() => {
    const onKey = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        handleSubmit();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const details = useMemo(
    () =>
      interview
        ? [
            ["Interview type", interview.interview_type],
            ["Difficulty", interview.difficulty],
            ["Questions", interview.max_questions],
            ["Time limit", interview.time_limit ? `${interview.time_limit} minutes` : "No limit"],
            ["Mode", live ? "Live (camera + microphone)" : "Practice (text only)"],
          ]
        : [],
    [interview, live],
  );

  if (phase === "loading") {
    return <PageLoader title="Preparing your interview" subtitle="Loading your session" />;
  }

  if (phase === "error") {
    return (
      <div className="flex min-h-screen items-center justify-center px-6">
        <Card className="w-full max-w-md text-center">
          <Alert title="Unable to load this interview">{error}</Alert>
          <Button className="mt-6 w-full" onClick={() => navigate("/dashboard")}>
            Back to dashboard
          </Button>
        </Card>
      </div>
    );
  }

  if (phase === "report") {
    return (
      <div className="min-h-screen">
        <AppHeader>
          <Button
            variant="secondary"
            size="sm"
            icon="printer"
            className="no-print"
            onClick={() => window.print()}
          >
            <span className="hidden sm:inline">Print</span>
          </Button>
          <Button size="sm" icon="plus" className="no-print" onClick={() => navigate("/interview")}>
            <span className="hidden sm:inline">New interview</span>
          </Button>
        </AppHeader>
        <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:py-10">
          <Button
            variant="ghost"
            size="sm"
            icon="arrowLeft"
            className="no-print mb-5"
            onClick={() => navigate("/dashboard")}
          >
            Dashboard
          </Button>
          {result ? (
            <Report result={result} />
          ) : error ? (
            <Card>
              <Alert title="Report unavailable">{error}</Alert>
              <Button className="mt-5" icon="refresh" onClick={loadResult}>
                Try again
              </Button>
            </Card>
          ) : (
            <Card className="flex flex-col items-center py-20">
              <Spinner className="h-8 w-8 text-indigo-600" />
              <p className="mt-4 text-sm font-medium text-slate-500">Building your report</p>
            </Card>
          )}
        </main>
      </div>
    );
  }

  if (phase === "lobby") {
    const indexed = sources.filter((item) => item.source_type in SOURCE_LABELS);

    return (
      <div className="min-h-screen">
        <AppHeader />
        <main className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
          <Card className="space-y-7 p-8">
            <div>
              <Pill tone="indigo">Ready to begin</Pill>
              <h1 className="font-display mt-3 text-3xl font-semibold tracking-tight text-ink">
                {interview.role}
              </h1>
              <p className="mt-2 text-sm leading-6 text-slate-500">
                Take a moment to settle in. The timer starts as soon as you begin.
              </p>
            </div>

            <dl className="grid gap-4 sm:grid-cols-2">
              {details.map(([label, value]) => (
                <div
                  key={label}
                  className="rounded-xl bg-slate-50 px-4 py-3 ring-1 ring-inset ring-slate-100"
                >
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    {label}
                  </dt>
                  <dd className="mt-1 text-sm font-semibold text-ink">{value}</dd>
                </div>
              ))}
            </dl>

            <div>
              <h2 className="mb-3 text-sm font-semibold text-ink">Personalisation sources</h2>
              {indexed.length ? (
                <div className="flex flex-wrap gap-2">
                  {indexed.map((item) => (
                    <Pill key={item.source_type} tone="emerald">
                      <Icon name="check" className="h-3 w-3" strokeWidth={3} />
                      {SOURCE_LABELS[item.source_type]} · {item.chunks} section
                      {item.chunks === 1 ? "" : "s"}
                    </Pill>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-slate-500">
                  No resume or job description was added, so questions will be based on the role
                  only.
                </p>
              )}
            </div>

            {live && (
              <Alert tone="info" title="Camera and microphone">
                Your browser will ask for access. Camera frames are analysed on the server with
                OpenCV for your presence report and are not stored. Speak your answers for a voice
                report.
              </Alert>
            )}
            {error && <Alert>{error}</Alert>}

            <div className="flex flex-col gap-3 sm:flex-row sm:justify-between">
              <Button variant="secondary" icon="arrowLeft" onClick={() => navigate("/dashboard")}>
                Back
              </Button>
              <Button size="lg" icon="play" loading={Boolean(busy)} onClick={handleBegin}>
                {busy ? "Preparing" : "Begin interview"}
              </Button>
            </div>
            {busy && <p className="text-center text-sm text-slate-500">{busy}...</p>}
          </Card>
        </main>
      </div>
    );
  }

  const total = interview.max_questions;
  const number = question?.question_number || questions.length;
  const warning = timeLeft !== null && timeLeft <= 60;
  const words = countWords(answer);

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 bg-white/75 shadow-[0_1px_0_rgba(125,85,255,0.15)] backdrop-blur-xl">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
          <Logo to="/dashboard" />
          <div className="hidden min-w-0 flex-1 px-6 md:block">
            <div className="mx-auto max-w-md">
              <div className="mb-1.5 flex justify-between text-xs font-medium text-slate-500">
                <span className="truncate">{interview.role}</span>
                <span>
                  Question {number} of {total}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-slate-100">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-indigo-700 transition-all duration-500"
                  style={{ width: `${Math.min(100, (number / total) * 100)}%` }}
                />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {timeLeft !== null && (
              <span
                className={cx(
                  "flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-bold tabular-nums ring-1 ring-inset",
                  warning
                    ? "animate-pulse bg-rose-50 text-rose-600 ring-rose-200"
                    : "bg-slate-50 text-ink ring-slate-200",
                )}
                aria-label="Time remaining"
              >
                <Icon name="clock" className="h-4 w-4" />
                {formatClock(timeLeft)}
              </span>
            )}
            <Button
              variant="danger"
              size="sm"
              onClick={() => setConfirmFinish(true)}
              disabled={Boolean(busy)}
            >
              Finish
            </Button>
          </div>
        </div>
      </header>

      <main
        className={cx(
          "mx-auto grid max-w-7xl gap-6 px-4 py-8 sm:px-6 lg:px-8",
          live && "lg:grid-cols-[1fr_340px]",
        )}
      >
        <div className="space-y-6">
          <Card className="relative overflow-hidden p-0">
            <div className="absolute inset-y-0 left-0 w-1.5 bg-gradient-to-b from-indigo-500 to-indigo-700" />
            <div className="p-7 pl-9">
              <div className="flex items-center gap-2.5">
                <Pill tone="indigo">Question {number}</Pill>
                <Pill>{interview.interview_type}</Pill>
              </div>
              <p className="mt-4 font-display text-2xl font-medium leading-9 tracking-tight text-ink sm:text-[1.7rem]">
                {question?.question_text}
              </p>
            </div>
          </Card>

          <Card>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="font-display text-xl font-semibold text-ink">Your answer</h2>
              <span className="text-xs font-medium text-slate-400">
                {words} words · Ctrl + Enter to submit
              </span>
            </div>

            {live ? (
              <SpeechInput
                value={answer}
                onChange={setAnswer}
                onMetrics={(metrics) => {
                  metricsRef.current = metrics;
                }}
                language={speechLanguage}
                disabled={Boolean(busy)}
                resetKey={resetKey}
              />
            ) : (
              <textarea
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
                disabled={Boolean(busy)}
                rows={11}
                placeholder="Type your answer here..."
                className="w-full resize-y rounded-2xl border border-slate-200 bg-white px-5 py-4 text-[15px] leading-7 text-ink outline-none transition placeholder:text-slate-400 focus:border-indigo-400 focus:ring-4 focus:ring-indigo-100 disabled:opacity-60"
              />
            )}

            {error && (
              <div className="mt-4">
                <Alert>{error}</Alert>
              </div>
            )}

            <div className="mt-5 flex items-center justify-between gap-4">
              <p className="text-xs text-slate-400">
                Your draft is saved automatically on this device.
              </p>
              <Button
                size="lg"
                iconRight="send"
                loading={Boolean(busy)}
                disabled={!answer.trim()}
                onClick={handleSubmit}
              >
                {number >= total ? "Submit and finish" : "Submit answer"}
              </Button>
            </div>
            {busy && (
              <p className="mt-3 text-right text-sm font-medium text-indigo-600">{busy}...</p>
            )}
          </Card>
        </div>

        {live && (
          <aside className="space-y-6">
            <div className="lg:sticky lg:top-24 space-y-6">
              <CameraMonitor interviewId={id} />
              <Card className="p-5">
                <h3 className="text-sm font-semibold text-ink">Interview tips</h3>
                <ul className="mt-3 space-y-2.5 text-sm leading-6 text-slate-500">
                  <li className="flex gap-2.5">
                    <Icon name="check" className="mt-1 h-4 w-4 shrink-0 text-emerald-500" />
                    Look at the camera and keep your face centered.
                  </li>
                  <li className="flex gap-2.5">
                    <Icon name="check" className="mt-1 h-4 w-4 shrink-0 text-emerald-500" />
                    Speak at a steady pace and pause between ideas.
                  </li>
                  <li className="flex gap-2.5">
                    <Icon name="check" className="mt-1 h-4 w-4 shrink-0 text-emerald-500" />
                    Give a concrete example from real work.
                  </li>
                </ul>
              </Card>
            </div>
          </aside>
        )}
      </main>

      {confirmFinish && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md rounded-2xl bg-white p-7 shadow-2xl animate-rise"
          >
            <h2 className="text-lg font-bold text-ink">Finish this interview?</h2>
            <p className="mt-2 text-sm leading-6 text-slate-500">
              {answer.trim()
                ? "Your current answer will be submitted, and your report will be generated from what you have answered so far."
                : "Your report will be generated from the questions you have answered so far."}
            </p>
            <div className="mt-6 flex justify-end gap-3">
              <Button variant="secondary" onClick={() => setConfirmFinish(false)}>
                Keep going
              </Button>
              <Button variant="dark" onClick={() => finish("Building your report")}>
                Finish and see report
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
