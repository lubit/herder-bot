use herdr_bot_protocol::{DispatchRecord, QuestionView};

use crate::dispatch_record::WorkerAttempt;
use crate::dispatcher::{WorkerAction, WorkerDispatcher, WorkerInspection};
use crate::guard::GuardPhase;
use crate::protocol::{WorkerAnswer, WorkerAnswerStatus, format_pty_answer_prompt, write_worker_answer};
use crate::run_store::RunStore;
use crate::WorkerResult;

impl WorkerDispatcher {
    pub(crate) async fn deliver_answer(&self, question: &QuestionView) -> WorkerResult<bool> {
        let Some(work) = answer_worker(&self.store, question)? else {
            self.store.record_answer_delivery(&question.question_id, question.version, None)?;
            return Ok(false);
        };
        let _guard = self.lock_work(&work.work_id).await?;
        let Some(latest) = self.store.get_question(&question.question_id)? else { return Ok(false); };
        if latest.status != "answered" || latest.version != question.version { return Ok(false); }
        if latest.delivered_at.is_some() { return Ok(true); }

        let now = self.store.now();
        let mut answer = WorkerAnswer::new(latest.event_id.clone(), WorkerAnswerStatus::Answered,
            latest.answered_at.unwrap_or(now));
        if let Some(value) = &latest.answer_text {
            if latest.choices.contains(value) { answer.choice = Some(value.clone()); }
            else { answer.text = Some(value.clone()); }
        }
        answer.answered_by.clone_from(&latest.answered_by);

        let delivered = self.write_and_wake(&work, &latest, answer).await;
        let delivered_at = matches!(delivered, Ok(true)).then_some(now);
        self.store.record_answer_delivery(&latest.question_id, latest.version, delivered_at)?;
        delivered
    }

    async fn write_and_wake(&self, work: &WorkerAttempt, question: &QuestionView, answer: WorkerAnswer) -> WorkerResult<bool> {
        let Some(identity) = &work.attempt_identity else { return Ok(false); };
        let secrets = self.store.secrets();
        let prompt = format_pty_answer_prompt(&answer, secrets)?;
        write_worker_answer(&work.attempt_path, identity, answer, secrets)?;

        if self.store.get_dispatch(&question.dispatch_id)?.is_none_or(|dispatch| !accepts_wake(&dispatch, question)) {
            return Ok(true);
        }
        let result = match self.authorize(&work.work_id, GuardPhase::Live).await? {
            WorkerInspection::Ready { fingerprint, .. } => self.issue(&work.work_id, |conn, _| {
                Ok(crate::dispatch_record::get_dispatch(conn, &question.dispatch_id)?
                    .is_some_and(|dispatch| accepts_wake(&dispatch, question)))
            }, || self.hc.send(&fingerprint.terminal_id, &prompt)).await?,
            WorkerInspection::Blocked(reason) => reason,
        };
        if result == WorkerAction::Ok { self.store.touch_worker(&work.work_id)?; }
        // A closed, stale, or kept Worker can still read the file if it has access to the attempt.
        Ok(result != WorkerAction::Unavailable)
    }

    pub(crate) fn dismiss_expired_answer(&self, question: &QuestionView) -> WorkerResult<()> {
        if let Some(work) = answer_worker(&self.store, question)?
            && let Some(identity) = &work.attempt_identity {
            let mut answer = WorkerAnswer::new(question.event_id.clone(), WorkerAnswerStatus::Dismissed, self.store.now());
            answer.reason = Some("Question expired before answer".into());
            write_worker_answer(&work.attempt_path, identity, answer, self.store.secrets())?;
        }
        Ok(())
    }
}

fn answer_worker(store: &RunStore, question: &QuestionView) -> WorkerResult<Option<WorkerAttempt>> {
    let Some(dispatch) = store.get_dispatch(&question.dispatch_id)? else { return Ok(None); };
    if dispatch.current_attempt_id.as_deref() != Some(&question.attempt_id) { return Ok(None); }
    let Some(id) = &dispatch.work_id else { return Ok(None); };
    Ok(store.worker(id)?.filter(|work| work.attempt_id == question.attempt_id))
}

fn accepts_wake(dispatch: &DispatchRecord, question: &QuestionView) -> bool {
    dispatch.current_attempt_id.as_deref() == Some(&question.attempt_id)
        && matches!(dispatch.status.as_str(), "running" | "waiting_for_input")
}
