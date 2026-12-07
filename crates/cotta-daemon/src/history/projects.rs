//! Which project a session belongs to (daemon-api.md §4.1, decision 18): the git repository its directory is in, a
//! linked worktree counting as its main repository (the session notes the worktree and branch); outside git, the
//! directory itself. Read from `.git` on disk, without running git; a directory that no longer exists is its own
//! project.
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Place {
    /// The project's directory.
    pub project: PathBuf,
    /// The linked worktree's directory name, when the session is in one.
    pub worktree: Option<String>,
    pub branch: Option<String>,
}

/// The project id: the path as Claude Code names its project folders (each character other than a letter or digit
/// becomes `-`).
pub fn project_id(path: &Path) -> String {
    path.to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// The branch checked out, from a git directory's `HEAD` (none when detached).
fn branch(git_dir: &Path) -> Option<String> {
    let head = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    head.trim().strip_prefix("ref: refs/heads/").map(str::to_owned)
}

/// `..` and `.` taken out without following links, so paths keep the form the transcripts use.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// Where a session in `cwd` belongs.
pub fn place(cwd: &Path) -> Place {
    let alone = || Place {
        project: cwd.to_owned(),
        worktree: None,
        branch: None,
    };
    let Some(top) = cwd.ancestors().find(|dir| dir.join(".git").exists()) else {
        return alone();
    };
    let dot_git = top.join(".git");
    if dot_git.is_dir() {
        return Place {
            project: top.to_owned(),
            worktree: None,
            branch: branch(&dot_git),
        };
    }
    // A linked worktree (or a submodule): `.git` is a file naming the git directory.
    let Some(git_dir) = std::fs::read_to_string(&dot_git)
        .ok()
        .and_then(|text| text.trim().strip_prefix("gitdir:").map(|p| top.join(p.trim())))
    else {
        return alone();
    };
    let branch = branch(&git_dir);
    // A worktree's git directory says where the shared one is (`commondir`, relative to it); the main repository is
    // the folder that holds that. A submodule has none and is a project of its own.
    let common = std::fs::read_to_string(git_dir.join("commondir"))
        .ok()
        .map(|c| normalize(&git_dir.join(c.trim())));
    match common {
        Some(common) if common.file_name().is_some_and(|n| n == ".git") => Place {
            project: common.parent().unwrap_or(top).to_owned(),
            worktree: top.file_name().map(|n| n.to_string_lossy().into_owned()),
            branch,
        },
        _ => Place {
            project: top.to_owned(),
            worktree: None,
            branch,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_claude_code_folder_names() {
        assert_eq!(project_id(Path::new("/Users/me/source code/a.b")), "-Users-me-source-code-a-b");
    }

    #[test]
    fn a_worktree_belongs_to_its_main_repository() {
        let root = std::env::temp_dir().join(format!("cotta-projects-{}", rand::random::<u64>()));
        let repo = root.join("repo");
        let worktree = root.join("wt");
        std::fs::create_dir_all(repo.join(".git/worktrees/wt")).unwrap();
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(worktree.join("deep")).unwrap();
        std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(repo.join(".git/worktrees/wt/HEAD"), "ref: refs/heads/feat/x\n").unwrap();
        std::fs::write(repo.join(".git/worktrees/wt/commondir"), "../..\n").unwrap();
        std::fs::write(
            worktree.join(".git"),
            format!("gitdir: {}\n", repo.join(".git/worktrees/wt").display()),
        )
        .unwrap();

        let main = place(&repo.join("src"));
        assert_eq!(
            (main.project.as_path(), main.worktree, main.branch.as_deref()),
            (repo.as_path(), None, Some("main"))
        );
        let linked = place(&worktree.join("deep"));
        assert_eq!(linked.project, repo);
        assert_eq!(linked.worktree.as_deref(), Some("wt"));
        assert_eq!(linked.branch.as_deref(), Some("feat/x"));
        let outside = place(&root.join("gone"));
        assert_eq!((outside.project, outside.branch), (root.join("gone"), None));
        let _ = std::fs::remove_dir_all(root);
    }
}
