use super::{Read, centred, unread};
use crate::protocol::{ClientMessage, TabInfo};
use crate::shell::Comet;
use rune::{El, Tx, col};
use rune_kit::{FileNode, FileTree, Kit, Tree, TreeItem, TreeModel, TreeStyle};
use rune_theme_opencode::icons as ic;

type Model = TreeModel<FileNode<()>>;

/// A project's files, for every tab that shows them.
pub struct Listed {
    stamp: String,
    tree: Model,
}

impl Listed {
    fn new(project: &str, paths: &[String], stamp: String, before: Option<&Model>) -> Listed {
        // A folder keeps its own row, so the ones the user opened stay open as files come and go.
        let mut tree = FileTree::new().compact_folders(false).key(key(project)).build(paths.iter().map(|path| (path, ())));
        if let Some(before) = before {
            let tops: Vec<&str> = tree.children(None).collect();
            let open: Vec<String> = tops.into_iter().flat_map(|top| tree.subtree(top)).filter(|node| node.dir && before.is_expanded(&node.path)).map(|node| node.path.clone()).collect();
            for folder in open {
                tree.set_expanded(&folder, true);
            }
            if let Some(cursor) = before.cursor() {
                tree.select(cursor);
            }
        }
        Listed { stamp, tree }
    }
}

fn key(project: &str) -> String {
    format!("files-{project}")
}

impl Comet {
    pub(super) fn ask_files(&mut self, project: &str) {
        let req_id = self.next_req_id();
        let stamp = self.panel.lists.get(project).map(|listed| listed.stamp.clone());
        self.panel.list_reads.insert(project.to_owned(), Read::Asked(req_id.clone()));
        self.tell(ClientMessage::FilesList { project: project.to_owned(), stamp, req_id: Some(req_id) });
    }

    pub fn take_files(&mut self, project: String, paths: Vec<String>, stamp: String, unchanged: bool, req_id: Option<&str>) -> bool {
        if let Some(id) = req_id
            && !self.panel.list_reads.get(&project).is_some_and(|read| read.asked(id))
        {
            return false;
        }
        self.panel.list_reads.remove(&project);
        if unchanged {
            return false;
        }
        let before = self.panel.lists.get(&project).map(|listed| &listed.tree);
        let listed = Listed::new(&project, &paths, stamp, before);
        self.panel.lists.insert(project, listed);
        true
    }
}

pub(super) fn view(s: &Comet, tab: &TabInfo, k: &Kit) -> El {
    let project = &tab.project;
    let Some(listed) = s.panel.lists.get(project) else {
        return unread(k, s.panel.list_reads.get(project), "Listing the files…", "Comet could not list the files");
    };
    if listed.tree.is_empty() {
        return centred(k, "There are no files to show. Comet lists the files of a Git repository.");
    }
    let (get, get_mut, open_in, folder) = (project.clone(), project.clone(), tab.id.clone(), project.clone());
    let mut style = TreeStyle::from_kit(k).chevron_only_folders(true).label(crate::theme::text(13.0), k.c.text_muted, k.c.text_base).chevron(&ic::CHEVRON_DOWN);
    style.selected = k.c.layer_02;
    let tree = Tree::new(
        move |s: &Comet| &s.panel.lists.get(&get).expect("the files that show").tree,
        move |s: &mut Comet| &mut s.panel.lists.get_mut(&get_mut).expect("the files that show").tree,
        FileNode::label,
    )
    .name("Files")
    .style(style)
    .row(|node, _| {
        let item = TreeItem::new(node.name.as_str());
        if node.dir { item } else { item.icon(crate::icons::file_icon(&node.path)) }
    })
    .open_on_click(true)
    .on_open(move |s: &mut Comet, path, _: &mut Tx| s.open_file(&open_in, &format!("{}/{path}", folder.trim_end_matches('/')), None))
    .build(s, k);
    col().w_full().grow(1.0).min_h(0.0).px(8.0).pb(8.0).child(tree.grow(1.0).min_h(0.0))
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{click, get, message, sent, settle, window};
    use crate::pane_tabs::{FILES, PaneTab};
    use crate::shell::Comet;
    use rune::Runtime;
    use serde_json::json;

    fn answer(rt: &mut Runtime<Comet>, fields: serde_json::Value) -> serde_json::Value {
        let asked = sent(rt, "files.list").pop().expect("the files are asked for");
        let mut listed = json!({ "type": "files.listed", "project": "/code/x", "paths": [], "stamp": "1", "reqId": asked["reqId"] });
        listed.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        get(rt, message(listed));
        asked
    }

    fn files() -> Runtime<Comet> {
        let mut rt = window();
        rt.update(|s, tx| s.show_pane_tab("t", FILES, tx));
        rt.update(|s, _| s.toggle_panel());
        settle(&mut rt);
        rt
    }

    fn rows(rt: &Runtime<Comet>) -> Vec<String> {
        rt.elements().into_iter().filter(|e| e.role == "treeitem").filter_map(|e| e.label).collect()
    }

    fn press(rt: &mut Runtime<Comet>, label: &str) {
        let r = rt.elements().into_iter().find(|e| e.role == "treeitem" && e.label.as_deref() == Some(label)).unwrap_or_else(|| panic!("{label} shows")).rect;
        rt.pointer_down(r[0] + r[2] / 2.0, r[1] + r[3] / 2.0);
        rt.pointer_up(r[0] + r[2] / 2.0, r[1] + r[3] / 2.0);
        settle(rt);
    }

    #[test]
    fn a_folder_opens_in_place_and_a_file_opens_in_the_pane() {
        let mut rt = files();
        answer(&mut rt, json!({ "paths": ["README.md", "src/deep/a.rs", "src/b.rs"] }));
        assert_eq!(rows(&rt), ["src", "README.md"]);
        press(&mut rt, "src");
        press(&mut rt, "deep");
        assert_eq!(rows(&rt), ["src", "deep", "a.rs", "b.rs", "README.md"]);
        press(&mut rt, "a.rs");
        let tab = &rt.state.workspace.tabs[0];
        assert!(matches!(rt.state.pane_front(tab), PaneTab::File(file) if file.path == "/code/x/src/deep/a.rs"));
        click(&mut rt, "panel-files");
        assert_eq!(rows(&rt).len(), 5, "the tree is as it was");
    }

    #[test]
    fn a_later_list_keeps_the_open_folders_and_an_unchanged_one_sends_no_paths() {
        let mut rt = files();
        answer(&mut rt, json!({ "paths": ["src/a.rs", "test/b.rs"] }));
        press(&mut rt, "src");
        rt.update(|s, _| s.pane_stale("t"));
        rt.update(|s, _| s.sync_panel());
        assert_eq!(answer(&mut rt, json!({ "unchanged": true }))["stamp"], "1");
        assert_eq!(rows(&rt), ["src", "a.rs", "test"]);
        rt.update(|s, _| s.pane_stale("t"));
        rt.update(|s, _| s.sync_panel());
        answer(&mut rt, json!({ "paths": ["lib/c.rs", "src/a.rs", "src/new.rs"], "stamp": "2" }));
        assert_eq!(rows(&rt), ["lib", "src", "a.rs", "new.rs"]);
    }

    #[test]
    fn it_says_when_there_are_no_files_and_when_the_list_failed() {
        let words = |rt: &Runtime<Comet>, words: &str| rt.elements().iter().any(|e| e.text.as_deref().is_some_and(|t| t.starts_with(words)));
        let mut rt = files();
        answer(&mut rt, json!({}));
        assert!(words(&rt, "There are no files to show."));
        let mut rt = files();
        let id = sent(&rt, "files.list").pop().unwrap()["reqId"].clone();
        get(&mut rt, message(json!({ "type": "error", "message": "no", "reqId": id })));
        assert!(words(&rt, "Comet could not list the files"));
        click(&mut rt, "read-retry");
        assert_eq!(sent(&rt, "files.list").len(), 1);
    }

    #[test]
    fn the_files_go_once_no_tab_shows_them() {
        let mut rt = files();
        answer(&mut rt, json!({ "paths": ["a.rs"] }));
        rt.update(|s, _| s.close_pane_tab("t", FILES));
        assert!(rt.state.panel.lists.is_empty());
    }
}
