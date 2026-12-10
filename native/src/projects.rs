//! What the core reads about each project.

use crate::protocol::{CommandInfo, CommandSource, McpServer, PluginContributions, ProjectData, Skill, Space, ThreadSummary, Worktree};
use std::collections::HashMap;

#[derive(Default)]
pub struct Project {
    /// The recent threads of the project and of its repo's other checkouts, open in a tab or not. None until read.
    pub threads: Option<Vec<ThreadSummary>>,
    /// The checkouts of the project's repo, the main one first. None until read, and empty outside a Git repo.
    pub worktrees: Option<Vec<Worktree>>,
    /// None until read or outside a Git repo.
    pub space: Option<Space>,
    /// Each agent's skills and commands in the project, by agent. None until read, and None for an agent that could never be asked.
    pub skills: Option<HashMap<String, Option<Vec<Skill>>>>,
    /// The project's own commands, which the Commands card runs. None until read.
    pub commands: Option<Vec<CommandInfo>>,
    /// Commands the project's files define, for the command editor's import menu. None until read.
    pub command_sources: Option<Vec<CommandSource>>,
    /// What the project's plugins offer in the palette.
    pub plugins: Option<PluginContributions>,
    /// Images in the project that look like its logo, for the icon picker, as paths inside it. None until read.
    pub icons: Option<Vec<String>>,
    /// The project's shared MCP servers once read. `None` until read; `Some(None)` if the last read failed.
    pub mcp: Option<Option<Vec<McpServer>>>,
}

impl Project {
    /// An agent's skills and commands in the project. None until read, and when the agent could not be asked.
    pub fn skills_of(&self, agent: &str) -> Option<&[Skill]> {
        self.skills.as_ref()?.get(agent)?.as_deref()
    }
}

impl Project {
    /// Takes each agent's skills and commands, read again on each ask. An agent that could not be asked keeps its last.
    fn read_skills(&mut self, read: HashMap<String, Option<Vec<Skill>>>) {
        let skills = self.skills.get_or_insert_default();
        for (agent, list) in read {
            let last = skills.entry(agent).or_default();
            *last = list.or_else(|| last.take());
        }
    }
}

#[derive(Default)]
pub struct Projects {
    by_dir: HashMap<String, Project>,
}

impl Projects {
    pub fn get(&self, dir: &str) -> Option<&Project> {
        self.by_dir.get(dir)
    }

    /// The folder that names a project to the user: for a folder in a worktree, the matching folder in its
    /// repo's main checkout, once its Space is read. A worktree's tab shows its repo's name and mark.
    pub fn home<'a>(&'a self, dir: &'a str) -> &'a str {
        self.get(dir).and_then(|p| p.space.as_ref()).and_then(|s| s.worktree.as_ref()).map_or(dir, |w| w.main.as_str())
    }

    /// Takes one part the core read.
    pub fn read(&mut self, dir: String, data: ProjectData) {
        let project = self.by_dir.entry(dir).or_default();
        match data {
            ProjectData::Threads(threads) => project.threads = Some(threads),
            ProjectData::Worktrees(worktrees) => project.worktrees = Some(worktrees),
            ProjectData::Space(space) => project.space = space,
            ProjectData::Skills(read) => project.read_skills(read),
            ProjectData::Icons(icons) => project.icons = Some(icons),
            ProjectData::Commands(commands) => project.commands = Some(commands),
            ProjectData::CommandSources(sources) => project.command_sources = Some(sources),
            ProjectData::Plugins(plugins) => project.plugins = Some(plugins),
            ProjectData::Other => {}
        }
    }

    /// Records the project's MCP servers once read (shared across agents because Comet's MCP gateway is project-scoped).
    pub fn read_mcp(&mut self, dir: String, _agent: String, servers: Option<Vec<McpServer>>) {
        self.by_dir.entry(dir).or_default().mcp = Some(servers);
    }
}

/// The parts a tab shows about its project: the start screen's threads and checkouts, and the cards' Space and commands.
pub const START_PARTS: [&str; 4] = ["threads", "worktrees", "space", "commands"];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_threads_and_space_and_a_folder_outside_git() {
        let mut projects = Projects::default();
        let data = |json: serde_json::Value| serde_json::from_value::<ProjectData>(json).unwrap();
        projects.read("/a".into(), data(serde_json::json!({ "part": "threads", "value": [{ "id": "s", "agent": "claude", "title": "T", "updatedAt": 5.0, "project": "/a" }] })));
        projects.read("/a".into(), data(serde_json::json!({ "part": "space", "value": { "name": "a", "root": "/a", "branch": "main", "changes": {} } })));
        projects.read("/b".into(), data(serde_json::json!({ "part": "space", "value": null })));
        assert_eq!(projects.get("/a").unwrap().threads.as_ref().unwrap()[0].title, "T");
        assert_eq!(projects.get("/a").unwrap().space.as_ref().unwrap().branch, "main");
        assert!(projects.get("/b").unwrap().space.is_none());
    }

    #[test]
    fn names_a_worktree_by_its_main_checkout() {
        let mut projects = Projects::default();
        let space: ProjectData = serde_json::from_value(serde_json::json!({ "part": "space", "value": { "name": "w", "root": "/w", "branch": "comet/w", "worktree": { "main": "/a" }, "changes": {} } })).unwrap();
        projects.read("/w".into(), space);
        assert_eq!(projects.home("/w"), "/a");
        assert_eq!(projects.home("/a"), "/a");
    }

    #[test]
    fn keeps_each_agents_commands_apart_and_none_for_an_agent_that_could_not_be_asked() {
        let mut projects = Projects::default();
        assert!(Project::default().skills_of("claude").is_none());
        let first: ProjectData = serde_json::from_value(serde_json::json!({ "part": "skills", "value": { "claude": [{ "name": "pdf", "description": "Reads PDFs", "ownProject": false, "group": "User" }], "codex": [], "antigravity": null } })).unwrap();
        projects.read("/a".into(), first);
        let project = projects.get("/a").unwrap();
        assert_eq!(project.skills_of("claude").unwrap().iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["pdf"]);
        assert!(project.skills_of("codex").unwrap().is_empty());
        assert!(project.skills_of("antigravity").is_none());
        let next: ProjectData = serde_json::from_value(serde_json::json!({ "part": "skills", "value": { "claude": null, "codex": null } })).unwrap();
        projects.read("/a".into(), next);
        let project = projects.get("/a").unwrap();
        assert_eq!(project.skills_of("claude").unwrap().len(), 1, "a read that failed keeps the last list");
        assert!(project.skills_of("codex").unwrap().is_empty());
    }

    #[test]
    fn caches_project_mcp_servers_shared_across_agents() {
        let mut projects = Projects::default();
        assert!(projects.get("/a").and_then(|p| p.mcp.as_ref()).is_none());
        let server: McpServer = serde_json::from_value(serde_json::json!({ "name": "github", "status": "connected", "ownProject": false, "tools": 3, "toggleable": true })).unwrap();
        projects.read_mcp("/a".into(), "codex".into(), Some(vec![server]));
        let cached = projects.get("/a").unwrap().mcp.as_ref().unwrap().as_ref().unwrap();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].name, "github");
        projects.read_mcp("/a".into(), "claude".into(), None);
        assert!(projects.get("/a").unwrap().mcp.as_ref().unwrap().is_none());
    }
}
