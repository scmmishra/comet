//! The window's tabs and which one is in front. The app owns them, except the folder each is in, and the
//! core saves them as the app sends them. It sends them back on connect, and when it could not take one.

use crate::ids;
use crate::protocol::TabInfo;

pub const NEW_TAB_TITLE: &str = "New session";
/// A tab named after a message keeps this many characters of its first line.
const TITLE_LENGTH: usize = 40;
/// How many tabs ⌘1 to ⌘9 reach, from the first. `commands::SHOW_TAB` holds one shortcut for each.
pub const NUMBERED_TABS: usize = 9;

/// The ⌘ number that selects the tab at `index`, as `Workspace::show_tab_at` does. Tabs past the ninth have none.
pub fn tab_number(index: usize) -> Option<usize> {
    (index < NUMBERED_TABS).then_some(index + 1)
}

pub fn is_untitled(tab: &TabInfo) -> bool {
    tab.title == NEW_TAB_TITLE
}

#[derive(Clone, Debug, PartialEq)]
pub enum Place {
    /// At the end of the bar.
    End,
    /// Right after the active tab.
    Next,
    /// Right after a tab.
    After(String),
}

#[derive(Default)]
pub struct Workspace {
    pub tabs: Vec<TabInfo>,
    pub active: Option<String>,
    /// Folders tabs have opened, most recent first, as the core keeps them.
    pub recent: Vec<String>,
    /// The settings page that shows in place of the active tab, if any.
    pub settings_page: Option<String>,
}

impl Workspace {
    pub fn tab(&self, id: &str) -> Option<&TabInfo> {
        self.tabs.iter().find(|t| t.id == id)
    }

    pub fn active_tab(&self) -> Option<&TabInfo> {
        self.active.as_deref().and_then(|id| self.tab(id))
    }

    /// Whether the active tab's pane is open on its panel tab `id`.
    pub fn pane_shows(&self, id: &str) -> bool {
        self.active_tab().is_some_and(|t| t.panel_open == Some(true) && t.panel_active.as_deref() == Some(id))
    }

    /// The project the window works in: the active tab's, else the most recent one.
    pub fn project(&self) -> Option<String> {
        self.active_tab().map(|t| t.project.clone()).or_else(|| self.recent.first().cloned())
    }

    /// Takes the saved tabs, in place of any the core could not take.
    pub fn restore(&mut self, tabs: Vec<TabInfo>, active: Option<String>) {
        self.active = active.filter(|id| tabs.iter().any(|t| &t.id == id)).or_else(|| tabs.first().map(|t| t.id.clone()));
        self.tabs = tabs;
    }

    /// Adds a tab and brings it to the front.
    pub fn insert(&mut self, place: Place, tab: TabInfo) {
        let index = match place {
            Place::Next => self.after(self.active.as_deref()),
            Place::After(id) => self.after(Some(&id)),
            Place::End => self.tabs.len(),
        };
        self.insert_at(index, tab);
    }

    fn after(&self, id: Option<&str>) -> usize {
        self.tabs.iter().position(|t| Some(t.id.as_str()) == id).map_or(self.tabs.len(), |i| i + 1)
    }

    /// Adds back a closed tab the core returned, where it was. A tab that is there already only comes to the front.
    pub fn reopened(&mut self, tab: TabInfo, index: usize) {
        if self.tab(&tab.id).is_some() {
            return self.show_tab(&tab.id);
        }
        self.insert_at(index.min(self.tabs.len()), tab);
    }

    fn insert_at(&mut self, index: usize, tab: TabInfo) {
        self.active = Some(tab.id.clone());
        self.settings_page = None;
        self.tabs.insert(index, tab);
    }

    /// Takes a tab out. The tab before it comes to the front.
    pub fn close_tab(&mut self, id: &str) {
        let Some(index) = self.tabs.iter().position(|t| t.id == id) else { return };
        self.tabs.remove(index);
        self.settings_page = None;
        if self.active.as_deref() == Some(id) {
            self.active = self.tabs.get(index.saturating_sub(1)).map(|t| t.id.clone());
        }
    }

    /// Moves a tab to `to` in the bar. ⌘1 to ⌘9 follow the new order.
    pub fn reorder(&mut self, from: usize, to: usize) {
        if from < self.tabs.len() && to < self.tabs.len() {
            let tab = self.tabs.remove(from);
            self.tabs.insert(to, tab);
        }
    }

    /// Brings a tab to the front. Settings close, so the tab shows.
    pub fn show_tab(&mut self, id: &str) {
        self.active = Some(id.to_owned());
        self.settings_page = None;
    }

    /// Selects the tab at `index`, as ⌘1 to ⌘9 do. There is no tab past the last.
    pub fn show_tab_at(&mut self, index: usize) {
        if let Some(id) = self.tabs.get(index).map(|t| t.id.clone()) {
            self.show_tab(&id);
        }
    }

    pub fn change_tab(&mut self, id: &str, change: impl FnOnce(&mut TabInfo)) {
        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == id) {
            change(tab);
        }
    }

    /// Opens or closes a tab's view pane. Each tab keeps its own.
    pub fn set_panel_open(&mut self, id: &str, open: bool) {
        self.change_tab(id, |t| t.panel_open = Some(open));
        self.settings_page = None;
    }

    /// Shows a panel tab: a file, or Review when `panel` is None.
    pub fn show_panel_tab(&mut self, id: &str, panel: Option<String>) {
        self.change_tab(id, |t| t.panel_active = panel);
    }

    pub fn set_review_scope(&mut self, id: &str, scope: &str) {
        self.change_tab(id, |t| t.review_scope = Some(scope.to_owned()));
    }

    /// Shows a file in a tab's panel, at `line`, opening the panel. Each file has one tab: a file already
    /// open comes to the front and moves to the line.
    pub fn open_file_tab(&mut self, id: &str, path: &str, line: Option<u32>) {
        self.change_tab(id, |t| {
            let file_id = match t.files.iter_mut().find(|f| f.path == path) {
                Some(open) => {
                    open.line = line;
                    open.id.clone()
                }
                None => {
                    let file = crate::protocol::FileTabInfo { id: ids::uuid(), path: path.to_owned(), line };
                    let file_id = file.id.clone();
                    t.files.push(file);
                    file_id
                }
            };
            t.panel_active = Some(file_id);
            t.panel_open = Some(true);
        });
    }

    /// Opens a terminal in a tab's panel, opening the panel. Gives the terminal's id.
    pub fn new_terminal(&mut self, id: &str) -> Option<String> {
        let terminal = ids::uuid();
        self.change_tab(id, |t| {
            let mut names = std::iter::once("Terminal".to_owned()).chain((2..).map(|n| format!("Terminal {n}")));
            let title = names.find(|name| t.terminals.iter().all(|x| x.title != *name)).expect("a number is free");
            t.terminals.push(crate::protocol::TerminalInfo { id: terminal.clone(), title });
            t.panel_active = Some(terminal.clone());
            t.panel_open = Some(true);
        });
        self.tab(id).map(|_| terminal)
    }

    /// Shows a terminal of a tab's panel, opening the panel. Settings close, so it shows.
    pub fn show_terminal(&mut self, id: &str, terminal: &str) {
        self.show_panel_tab(id, Some(terminal.to_owned()));
        self.set_panel_open(id, true);
    }

    /// The tab that lists a terminal.
    pub fn tab_of_terminal(&self, id: &str) -> Option<&TabInfo> {
        self.tabs.iter().find(|t| t.terminals.iter().any(|x| x.id == id))
    }

    /// Closes a panel terminal. The core ends the shell of a terminal no tab lists.
    pub fn close_terminal(&mut self, id: &str, terminal: &str) {
        self.change_tab(id, |t| t.terminals.retain(|x| x.id != terminal));
    }

    pub fn close_file_tab(&mut self, id: &str, file: &str) {
        self.change_tab(id, |t| t.files.retain(|f| f.id != file));
    }

    /// Names a tab after the first line of `text`.
    pub fn name_tab(&mut self, id: &str, text: &str) {
        let line = text.trim().lines().next().unwrap_or("");
        let title = match line.chars().count() {
            0 => NEW_TAB_TITLE.into(),
            n if n > TITLE_LENGTH => format!("{}…", line.chars().take(TITLE_LENGTH).collect::<String>()),
            _ => line.into(),
        };
        self.change_tab(id, |t| t.title = title);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(id: &str) -> TabInfo {
        TabInfo::test(id, &format!("/code/{id}"))
    }

    fn restored(ids: &[&str], active: &str) -> Workspace {
        let mut w = Workspace::default();
        w.restore(ids.iter().map(|id| tab(id)).collect(), Some(active.into()));
        w
    }

    fn order(w: &Workspace) -> Vec<&str> {
        w.tabs.iter().map(|t| t.id.as_str()).collect()
    }

    #[test]
    fn only_the_first_nine_tabs_have_a_number() {
        assert_eq!(tab_number(0), Some(1));
        assert_eq!(tab_number(8), Some(9));
        assert_eq!(tab_number(9), None);
    }

    #[test]
    fn a_saved_active_tab_that_is_gone_gives_the_front_to_the_first() {
        assert_eq!(restored(&["a", "b"], "b").active.as_deref(), Some("b"));
        assert_eq!(restored(&["a", "b"], "gone").active.as_deref(), Some("a"));
    }

    #[test]
    fn a_next_tab_opens_after_the_active_one_and_comes_to_the_front() {
        let mut w = restored(&["a", "b", "c"], "a");
        w.insert(Place::Next, tab("n"));
        w.insert(Place::After("b".into()), tab("m"));
        assert_eq!(order(&w), ["a", "n", "b", "m", "c"]);
        assert_eq!(w.active.as_deref(), Some("m"));
    }

    #[test]
    fn closing_the_active_tab_shows_the_one_before() {
        let mut w = restored(&["a", "b", "c"], "b");
        w.close_tab("b");
        assert_eq!(w.active.as_deref(), Some("a"));
        w.close_tab("c");
        assert_eq!(w.active.as_deref(), Some("a"), "closing another tab keeps the active one");
    }

    #[test]
    fn moving_and_reopening_keep_the_order() {
        let mut w = restored(&["a", "b", "c"], "a");
        w.reorder(0, 2);
        assert_eq!(order(&w), ["b", "c", "a"]);
        w.reorder(3, 0);
        w.reorder(0, 3);
        assert_eq!(order(&w), ["b", "c", "a"], "a move from or to past the last tab changes nothing");
        w.reopened(tab("d"), 9);
        w.reopened(tab("d"), 0);
        assert_eq!(order(&w), ["b", "c", "a", "d"], "a tab reopened twice is there once");
        assert_eq!(w.active.as_deref(), Some("d"));
    }

    #[test]
    fn a_file_opens_once_and_comes_to_the_front_at_its_new_line() {
        let mut w = restored(&["a"], "a");
        w.open_file_tab("a", "/code/a/x.rs", Some(3));
        w.show_panel_tab("a", None);
        w.open_file_tab("a", "/code/a/x.rs", Some(9));
        let tab = &w.tabs[0];
        assert_eq!(tab.files.len(), 1);
        assert_eq!(tab.files[0].line, Some(9));
        assert_eq!(tab.panel_active.as_deref(), Some(tab.files[0].id.as_str()));
        assert_eq!(tab.panel_open, Some(true));
    }

    #[test]
    fn closing_a_file_tab_leaves_the_others_open() {
        let mut w = restored(&["a"], "a");
        w.open_file_tab("a", "/code/a/x.rs", None);
        w.open_file_tab("a", "/code/a/y.rs", None);
        let x = w.tabs[0].files[0].id.clone();
        w.close_file_tab("a", &x);
        assert_eq!(w.tabs[0].files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["/code/a/y.rs"]);
    }

    #[test]
    fn a_review_scope_is_kept_by_its_own_tab() {
        let mut w = restored(&["a", "b"], "a");
        w.set_review_scope("b", "staged");
        assert_eq!((w.tabs[0].review_scope.as_deref(), w.tabs[1].review_scope.as_deref()), (None, Some("staged")));
    }

    #[test]
    fn no_two_terminals_of_a_tab_have_one_name() {
        let mut w = restored(&["a"], "a");
        let names = |w: &Workspace| w.tabs[0].terminals.iter().map(|t| t.title.clone()).collect::<Vec<_>>();
        let first = w.new_terminal("a").unwrap();
        w.new_terminal("a");
        w.close_terminal("a", &first);
        w.new_terminal("a");
        assert_eq!(names(&w), ["Terminal 2", "Terminal"]);
        w.new_terminal("a");
        assert_eq!(names(&w)[2], "Terminal 3");
    }

    #[test]
    fn a_long_first_line_names_the_tab() {
        let mut w = restored(&["a"], "a");
        w.name_tab("a", &format!("{}\nsecond line", "x".repeat(50)));
        assert_eq!(w.tabs[0].title, format!("{}…", "x".repeat(40)));
        w.name_tab("a", &"y".repeat(40));
        assert_eq!(w.tabs[0].title, "y".repeat(40), "a line that fits is kept whole");
        w.name_tab("a", "  \n");
        assert_eq!(w.tabs[0].title, NEW_TAB_TITLE);
    }
}
