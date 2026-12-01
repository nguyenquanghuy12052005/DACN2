import ast
from collections import Counter
import json
from pathlib import Path
import unittest


def notebook_functions():
    notebook = Path(__file__).resolve().parents[1] / "train-xgboost-colab.ipynb"
    cells = json.loads(notebook.read_text(encoding="utf-8"))["cells"]
    tree = ast.parse("".join(next(cell["source"] for cell in cells if cell["id"] == "step-7")))
    tree.body = [
        node for node in tree.body
        if isinstance(node, ast.FunctionDef)
        or isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name)
        and node.targets[0].id in ("LABELS", "FEATURES")
    ]
    scope = {"Counter": Counter}
    exec(compile(tree, str(notebook), "exec"), scope)
    return scope


class ColabCleaningTests(unittest.TestCase):
    def setUp(self):
        self.fn = notebook_functions()
        self.row = (0.0,) * 12
        self.a = {"session_id": "session", "window_start": "2026-01-01T00:00:00Z"}
        self.b = dict(self.a, window_start="2026-01-01T00:00:05Z")

    def test_only_repeated_source_is_removed_and_indices_survive(self):
        audit = {"partitions": {}}
        data = {"train": ([self.row]*3, [0, 0, 2], [self.a, self.a, self.b])}
        x, y, groups = self.fn["clean_windows"](data, audit)["train"]
        self.assertEqual(y, [0, 2])
        self.assertEqual(x, [self.row, self.row])
        self.assertEqual([g["source_row_index"] for g in groups], [0, 2])
        self.assertEqual(audit["partitions"]["train"]["duplicates_removed"], 1)
        self.assertNotIn("source_row_index", self.a)

    def test_conflicting_source_and_invalid_values_are_blocked(self):
        for vector, target, metadata in [
            (self.row, 3, self.a), ((0.5, *self.row[1:]), 0, self.a),
            (self.row, 0, dict(self.a, device_group="other")),
            ((1.1, *self.row[1:]), 0, self.b), (self.row, 0, dict(self.b, window_start="")),
        ]:
            with self.subTest(target=target, metadata=metadata), self.assertRaises(ValueError):
                self.fn["clean_windows"]({"train": ([self.row, vector], [0,target], [self.a,metadata])}, {"partitions": {}})

    def test_unseen_test_value_is_flagged_and_retained(self):
        audit = {"partitions": {}}
        test = (1.0, *self.row[1:])
        data = {"train": ([self.row], [0], [self.a]), "test": ([test], [1], [self.b])}
        result = self.fn["clean_windows"](data, audit)
        self.assertEqual(audit["train_ranges"]["r_no_grease"], (0,0))
        self.assertEqual(audit["partitions"]["test"]["outside_train_range"]["r_no_grease"], 1)
        self.assertEqual(result["test"][0], [test])
