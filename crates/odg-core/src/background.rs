//! Local, single-consumer queue. Session events stay in the regular session store.
use crate::fsutil::{ensure_private_dir, write_private_atomically};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Queued,
    Running,
    Completed,
    Failed,
    Interrupted,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Job {
    pub id: Uuid,
    pub workspace: PathBuf,
    pub task: String,
    pub worktree: bool,
    pub state: State,
    pub session: Option<String>,
    pub error: Option<String>,
}

pub struct Queue(PathBuf);
pub struct Worker {
    pub queue: Queue,
    _lock: File,
    claimed: HashSet<Uuid>,
}

impl Queue {
    pub fn open(home: &Path) -> io::Result<Self> {
        let path = home.join("background");
        ensure_private_dir(&path)?;
        Ok(Self(path))
    }

    fn lock_file(&self) -> io::Result<File> {
        File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.0.join("worker.lock"))
    }

    pub fn online(&self) -> io::Result<bool> {
        let file = self.lock_file()?;
        match file.try_lock_shared() {
            Ok(()) => Ok(false),
            Err(fs::TryLockError::WouldBlock) => Ok(true),
            Err(fs::TryLockError::Error(e)) => Err(e),
        }
    }

    pub fn worker(self) -> io::Result<Worker> {
        let lock = self.lock_file()?;
        lock.try_lock().map_err(|e| match e {
            fs::TryLockError::WouldBlock => io::Error::other("daemon already running"),
            fs::TryLockError::Error(e) => e,
        })?;
        let mut claimed = HashSet::new();
        // A crashed turn may already have modified files. Never replay it automatically.
        for mut job in self.list()? {
            if job.state != State::Queued {
                claimed.insert(job.id);
            }
            if job.state == State::Running {
                job.state = State::Interrupted;
                self.save(&job)?;
            }
        }
        Ok(Worker {
            queue: self,
            _lock: lock,
            claimed,
        })
    }

    pub fn submit(&self, workspace: &Path, task: &str, worktree: bool) -> io::Result<Job> {
        if task.trim().is_empty() || !workspace.is_dir() {
            return Err(io::Error::other("expected a workspace directory and a nonempty task"));
        }
        if !self.online()? {
            return Err(io::Error::other("start odg daemon run first"));
        }
        let job = Job {
            id: Uuid::now_v7(),
            workspace: workspace.canonicalize()?,
            task: task.trim().into(),
            worktree,
            state: State::Queued,
            session: None,
            error: None,
        };
        self.save(&job)?;
        Ok(job)
    }

    pub fn save(&self, job: &Job) -> io::Result<()> {
        write_private_atomically(&self.0.join(format!("{}.json", job.id)), &serde_json::to_vec(job)?)
    }

    pub fn list(&self) -> io::Result<Vec<Job>> {
        self.scan(&HashSet::new())
    }

    // Avoid opening and deserializing the full job history on each worker tick.
    fn scan(&self, skip: &HashSet<Uuid>) -> io::Result<Vec<Job>> {
        let mut jobs = Vec::new();
        for entry in fs::read_dir(&self.0)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") || !entry.file_type()?.is_file() {
                continue;
            }
            let Some(id) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .and_then(|s| Uuid::parse_str(s).ok())
            else {
                continue;
            };
            if skip.contains(&id) {
                continue;
            }
            match serde_json::from_slice::<Job>(&fs::read(&path)?) {
                Ok(job) if job.id == id => jobs.push(job),
                _ => eprintln!("invalid background job: {id}"),
            }
        }
        jobs.sort_by_key(|job| job.id);
        Ok(jobs)
    }
}

impl Worker {
    pub fn claim(&mut self) -> io::Result<Option<Job>> {
        let Some(mut job) = self
            .queue
            .scan(&self.claimed)?
            .into_iter()
            .find(|j| j.state == State::Queued)
        else {
            return Ok(None);
        };
        job.state = State::Running;
        self.queue.save(&job)?;
        self.claimed.insert(job.id);
        Ok(Some(job))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exclusive_worker_recovers_without_repeating_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let open = || Queue::open(tmp.path()).unwrap();
        assert!(open().submit(tmp.path(), "offline", false).is_err());
        let mut worker = open().worker().unwrap();
        assert!(open().worker().is_err());
        assert!(open().submit(tmp.path(), " ", false).is_err());
        let first = open().submit(tmp.path(), "first", true).unwrap();
        let mut claimed = worker.claim().unwrap().unwrap();
        assert_eq!(claimed.id, first.id);
        assert!(claimed.worktree);
        claimed.session = Some("example".into());
        worker.queue.save(&claimed).unwrap();
        let next = open().submit(tmp.path(), "next", false).unwrap();
        drop(worker);
        let mut restarted = open().worker().unwrap();
        let jobs = open().list().unwrap();
        let previous = jobs.iter().find(|j| j.id == first.id).unwrap();
        assert_eq!(previous.state, State::Interrupted);
        assert_eq!(previous.session.as_deref(), Some("example"));
        assert_eq!(restarted.claim().unwrap().unwrap().id, next.id);
        assert!(restarted.claim().unwrap().is_none());
    }
}
