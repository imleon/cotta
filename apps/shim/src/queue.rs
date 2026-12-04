//! The child's output lines, numbered and kept until the client acknowledges them.
//!
//! The newest lines stay in memory up to a byte budget; beyond it the oldest move to a spool file, which therefore
//! always holds the lowest sequence numbers. Lines are stored as raw bytes, never reordered or changed.

use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

/// A spooled line: its number and where its record starts in the spool file.
struct Spooled {
    seq: u64,
    offset: u64,
}

pub struct ReplayBatch {
    pub lines: Vec<(u64, Vec<u8>)>,
    pub has_more: bool,
}

pub struct Queue {
    next_seq: u64,
    memory: VecDeque<(u64, Vec<u8>)>,
    memory_bytes: usize,
    memory_cap: usize,
    spool_path: PathBuf,
    spool: Option<File>,
    spool_len: u64,
    spooled: VecDeque<Spooled>,
}

impl Queue {
    pub fn new(spool_path: PathBuf, memory_cap: usize) -> Queue {
        Queue {
            next_seq: 1,
            memory: VecDeque::new(),
            memory_bytes: 0,
            memory_cap,
            spool_path,
            spool: None,
            spool_len: 0,
            spooled: VecDeque::new(),
        }
    }

    /// Numbers and keeps one line; returns its sequence number and whether any line moved to the spool file.
    pub fn push(&mut self, line: Vec<u8>) -> io::Result<(u64, bool)> {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.memory_bytes += line.len();
        self.memory.push_back((seq, line));
        let mut spilled = false;
        while self.memory_bytes > self.memory_cap {
            let Some((old_seq, old_line)) = self.memory.pop_front() else {
                break;
            };
            self.memory_bytes -= old_line.len();
            self.spill(old_seq, &old_line)?;
            spilled = true;
        }
        Ok((seq, spilled))
    }

    fn spill(&mut self, seq: u64, line: &[u8]) -> io::Result<()> {
        if self.spool.is_none() {
            // Created 0600 at once: it holds Claude Code's output.
            let file = OpenOptions::new()
                .create(true)
                .truncate(true)
                .read(true)
                .write(true)
                .mode(0o600)
                .open(&self.spool_path)?;
            set_private(&self.spool_path);
            self.spool = Some(file);
            self.spool_len = 0;
        }
        let file = self.spool.as_mut().expect("spool open");
        // A record is the line's length, then the line: lines may hold any byte.
        file.seek(SeekFrom::Start(self.spool_len))?;
        file.write_all(&(line.len() as u64).to_le_bytes())?;
        file.write_all(line)?;
        self.spooled.push_back(Spooled {
            seq,
            offset: self.spool_len,
        });
        self.spool_len += 8 + line.len() as u64;
        Ok(())
    }

    /// Drops every line up to and including `seq`.
    pub fn ack(&mut self, seq: u64) {
        while self.spooled.front().is_some_and(|line| line.seq <= seq) {
            self.spooled.pop_front();
        }
        if self.spooled.is_empty() {
            self.drop_spool();
        }
        while self.memory.front().is_some_and(|(line_seq, _)| *line_seq <= seq) {
            let (_, line) = self.memory.pop_front().expect("front");
            self.memory_bytes -= line.len();
        }
    }

    /// Every kept line numbered above `after`, oldest first.
    #[cfg(test)]
    pub fn lines_after(&mut self, after: u64) -> io::Result<Vec<(u64, Vec<u8>)>> {
        Ok(self.lines_after_limited(after, usize::MAX)?.lines)
    }

    /// Up to roughly `max_bytes` of kept lines numbered above `after`, oldest first, plus whether more remain.
    /// Always returns at least one line when any exist, so a single large line still makes progress.
    pub fn lines_after_limited(&mut self, after: u64, max_bytes: usize) -> io::Result<ReplayBatch> {
        let mut lines = Vec::new();
        let mut bytes = 0usize;
        if let Some(first) = self.spooled.iter().position(|line| line.seq > after) {
            let file = self.spool.as_mut().expect("spooled lines have a spool file");
            file.seek(SeekFrom::Start(self.spooled[first].offset))?;
            let mut reader = BufReader::new(&*file);
            for line in self.spooled.iter().skip(first) {
                let mut length = [0u8; 8];
                reader.read_exact(&mut length)?;
                let len = u64::from_le_bytes(length) as usize;
                if !lines.is_empty() && bytes.saturating_add(len) > max_bytes {
                    return Ok(ReplayBatch { lines, has_more: true });
                }
                let mut record = vec![0u8; len];
                reader.read_exact(&mut record)?;
                bytes = bytes.saturating_add(len);
                lines.push((line.seq, record));
            }
        }
        for (seq, line) in self.memory.iter().filter(|(seq, _)| *seq > after) {
            if !lines.is_empty() && bytes.saturating_add(line.len()) > max_bytes {
                return Ok(ReplayBatch { lines, has_more: true });
            }
            bytes = bytes.saturating_add(line.len());
            lines.push((*seq, line.clone()));
        }
        let has_more = lines.last().is_some_and(|(last, _)| *last + 1 < self.next_seq);
        Ok(ReplayBatch { lines, has_more })
    }

    pub fn is_empty(&self) -> bool {
        self.memory.is_empty() && self.spooled.is_empty()
    }

    #[cfg(test)]
    pub fn last_seq(&self) -> u64 {
        self.next_seq - 1
    }

    #[cfg(test)]
    pub fn memory_bytes(&self) -> usize {
        self.memory_bytes
    }

    pub fn spooled_lines(&self) -> usize {
        self.spooled.len()
    }

    pub fn spool_path(&self) -> &Path {
        &self.spool_path
    }

    /// Removes the spool file (nothing in it is still needed).
    pub fn drop_spool(&mut self) {
        if self.spool.take().is_some() {
            let _ = std::fs::remove_file(&self.spool_path);
        }
        self.spool_len = 0;
    }
}

fn set_private(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_spool(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cotta-shim-queue-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("spool")
    }

    fn lines(queue: &mut Queue, after: u64) -> Vec<(u64, String)> {
        queue
            .lines_after(after)
            .unwrap()
            .into_iter()
            .map(|(seq, line)| (seq, String::from_utf8(line).unwrap()))
            .collect()
    }

    #[test]
    fn numbers_lines_and_drops_what_is_acknowledged() {
        let mut queue = Queue::new(temp_spool("ack"), 1 << 20);
        for text in ["a", "b", "c"] {
            queue.push(text.as_bytes().to_vec()).unwrap();
        }
        assert_eq!(lines(&mut queue, 0), vec![(1, "a".into()), (2, "b".into()), (3, "c".into())]);
        assert_eq!(lines(&mut queue, 2), vec![(3, "c".into())]);
        queue.ack(2);
        assert_eq!(lines(&mut queue, 0), vec![(3, "c".into())]);
        queue.ack(3);
        assert!(queue.is_empty());
        assert_eq!(queue.last_seq(), 3);
        assert_eq!(queue.push(b"d".to_vec()).unwrap().0, 4);
    }

    #[test]
    fn spills_the_oldest_lines_past_the_memory_budget_and_replays_them_in_order() {
        let spool = temp_spool("spill");
        let mut queue = Queue::new(spool.clone(), 10);
        let mut spilled_any = false;
        for i in 1..=20 {
            let (_, spilled) = queue.push(format!("line-{i:02}").into_bytes()).unwrap();
            spilled_any |= spilled;
        }
        assert!(spilled_any);
        assert!(queue.memory_bytes() <= 10);
        assert!(queue.spooled_lines() > 0);
        assert!(spool.exists());
        let all = lines(&mut queue, 0);
        assert_eq!(all.len(), 20);
        for (index, (seq, text)) in all.iter().enumerate() {
            assert_eq!(*seq, index as u64 + 1);
            assert_eq!(text, &format!("line-{:02}", index + 1));
        }
        // Replaying mid-spool, then spilling more, still keeps the order.
        assert_eq!(lines(&mut queue, 5).first().unwrap().0, 6);
        queue.push(b"line-21".to_vec()).unwrap();
        assert_eq!(lines(&mut queue, 19), vec![(20, "line-20".into()), (21, "line-21".into())]);
        assert_eq!(lines(&mut queue, 0).len(), 21);
    }

    #[test]
    fn deletes_the_spool_file_once_everything_in_it_is_acknowledged() {
        let spool = temp_spool("drop");
        let mut queue = Queue::new(spool.clone(), 4);
        for i in 0..6 {
            queue.push(format!("{i}{i}{i}").into_bytes()).unwrap();
        }
        let spooled = queue.spooled_lines() as u64;
        assert!(spooled > 0 && spool.exists());
        queue.ack(spooled - 1);
        assert!(spool.exists());
        queue.ack(spooled);
        assert!(!spool.exists());
        assert_eq!(lines(&mut queue, 0).len(), 6 - spooled as usize);
        queue.ack(6);
        assert!(queue.is_empty());
    }

    #[test]
    fn keeps_any_bytes_verbatim() {
        let mut queue = Queue::new(temp_spool("bytes"), 1);
        let odd = vec![0u8, 0xff, b' ', b'\r', 0xc3];
        queue.push(odd.clone()).unwrap();
        queue.push(Vec::new()).unwrap();
        let all = queue.lines_after(0).unwrap();
        assert_eq!(all, vec![(1, odd), (2, Vec::new())]);
    }

    #[test]
    fn reads_spooled_and_memory_lines_in_bounded_chunks() {
        let mut queue = Queue::new(temp_spool("chunks"), 20);
        for i in 1..=15 {
            queue.push(format!("chunk-line-{i:02}").into_bytes()).unwrap();
        }
        // Oversized single line still makes progress when max_bytes is smaller than it.
        let mut collected = Vec::new();
        let mut cursor = 0;
        let mut chunks = 0;
        loop {
            let batch = queue.lines_after_limited(cursor, 10).unwrap();
            chunks += 1;
            assert!(!batch.lines.is_empty());
            cursor = batch.lines.last().unwrap().0;
            collected.extend(batch.lines);
            if !batch.has_more {
                break;
            }
        }
        assert_eq!(chunks, 15);
        assert_eq!(collected.len(), 15);
        for (idx, (seq, bytes)) in collected.iter().enumerate() {
            assert_eq!(*seq, idx as u64 + 1);
            assert_eq!(bytes, format!("chunk-line-{:02}", idx + 1).as_bytes());
        }
    }
}
