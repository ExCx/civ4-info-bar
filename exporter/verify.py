#!/usr/bin/env python3
"""WSL verification for the Python 2.4 exporter (no Civ IV installation needed).

1. Static audit: parse the plugin with Python 3's AST and reject syntax that
   Python 2.4 does not understand (f-strings, `with`, ternaries, comprehensions,
   named `except ... as` handlers, combined try/except/finally, json/collections).
2. Runtime audit: import the plugin with a stubbed CvPythonExtensions module and
   exercise the serializer, atomic writer, collectors and writeSnapshot().
"""

from __future__ import annotations

import ast
import importlib.util
import json
import sys
import tempfile
import types
from pathlib import Path

HERE = Path(__file__).resolve().parent
PLUGIN = HERE / "Civ4InfoBarExporter.py"


class VerifyError(Exception):
    pass


def check_python24_syntax(source: str, path: Path) -> None:
    tree = ast.parse(source, filename=str(path))
    forbidden = {
        ast.With: "with statement",
        ast.AsyncWith: "async with statement",
        ast.JoinedStr: "f-string",
        ast.IfExp: "ternary expression",
        ast.SetComp: "set comprehension",
        ast.DictComp: "dict comprehension",
        ast.ListComp: "list comprehension",
        ast.NamedExpr: "walrus operator",
        ast.AsyncFunctionDef: "async def",
    }
    if hasattr(ast, "TryStar"):
        forbidden[ast.TryStar] = "try/except*"
    for node in ast.walk(tree):
        for node_type, label in forbidden.items():
            if isinstance(node, node_type):
                raise VerifyError("%s: %s is not Python 2.4 compatible" % (path.name, label))
        if isinstance(node, ast.ExceptHandler) and node.name:
            raise VerifyError("%s: 'except ... as e' is not Python 2.4 compatible" % path.name)
        if isinstance(node, ast.Try) and node.handlers and node.finalbody:
            raise VerifyError("%s: combined try/except/finally is not Python 2.4 compatible" % path.name)
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[0] in ("json", "collections"):
                    raise VerifyError("%s: import of %s is forbidden" % (path.name, alias.name))
        if isinstance(node, ast.ImportFrom) and (node.module or "").split(".")[0] in ("json", "collections"):
            raise VerifyError("%s: import of %s is forbidden" % (path.name, node.module))
    print("  OK: Python 2.4 syntax audit passed")


class FakeInfo:
    def __init__(self, type_name: str, description: str = "", name: str = ""):
        self.type_name = type_name
        self.description = description
        self.name = name

    def getType(self):
        return self.type_name

    def getDescription(self):
        return self.description

    def getName(self):
        return self.name


class FakeColor:
    """NiColorA-style object; deliberately no mapping interface."""

    def __init__(self, r, g, b):
        self.r, self.g, self.b = r, g, b


class FakeColorInfo:
    def getColor(self):
        return FakeColor(0.43, 0.48, 0.23)


class FakePlayerColorInfo:
    def getColorTypePrimary(self):
        return 7


class FakeMap:
    def getMapScriptName(self):
        return "Earth18Civs"


class FakeLeader:
    """Mirrors CvLeaderHeadInfo: getDescription + hasTrait, no getName/getTrait."""

    _traits = [0, 1]

    def getType(self):
        return "LEADER_SULEYMAN"

    def getDescription(self):
        return "Süleyman"  # deliberately accented: UTF-8 sanitization check

    def hasTrait(self, index):
        return index in self._traits


class FakeBuildingInfo:
    def __init__(self, holy_city=-1):
        self.holy_city = holy_city

    def getHolyCity(self):
        return self.holy_city


class FakePlayer:
    def getLeaderType(self):
        return 1

    def getCivilizationType(self):
        return 2

    def getPlayerColor(self):
        return 0

    def getEra(self):
        return 3

    def getHandicapType(self):
        return 5

    def getPlayerTextColorR(self):
        return 110

    def getPlayerTextColorG(self):
        return 122

    def getPlayerTextColorB(self):
        return 59

    def getCivics(self, index):
        return FakeGC.civic_indices[index]

    def isAnarchy(self):
        return FakeGC.anarchy

    def getAnarchyTurns(self):
        return 3 if FakeGC.anarchy else 0

    def getStateReligion(self):
        return FakeGC.religion

    def hasHolyCity(self, index):
        return FakeGC.holy_city and index == FakeGC.religion

    def countNumBuildings(self, index):
        return 1 if FakeGC.has_shrine and index == FakeGC.shrine_index else 0

    def getTeam(self):
        return 0

    def isGoldenAge(self):
        return FakeGC.golden_age

    def getGoldenAgeTurns(self):
        return 12 if FakeGC.golden_age else 0

    def greatPeopleThreshold(self, military):
        return 300


class FakeGame:
    """Mirrors CyGame: no getYear/getGameSpeed/getDifficulty/getMapScriptName."""

    def getActivePlayer(self):
        return 0

    def getHandicapType(self):
        return 5

    def getGameSpeedType(self):
        return 2

    def getStartYear(self):
        return -10000

    def getGameTurn(self):
        return 142  # 0-based: overlay should show 143

    def getGameTurnYear(self):
        return -9950

    def getSecretaryGeneral(self, index):
        return 0 if index == FakeGC.ap_index else -1

    def isOption(self, index):
        return index == 0


class FakeGC:
    religion = 3
    holy_city = True
    has_shrine = True
    shrine_index = 42
    anarchy = False
    golden_age = True
    ap_index = 7
    civic_indices = [0, 6, 12, 18, 24, 30, 36, 42]
    civic_option_names = [
        ("CIVICOPTION_GOVERNMENT", "Government"),
        ("CIVICOPTION_LEGAL", "Legal"),
        ("CIVICOPTION_LABOR", "Labor"),
        ("CIVICOPTION_ECONOMY", "Economy"),
        ("CIVICOPTION_RELIGION", "Religion"),
        ("CIVICOPTION_EDUCATION", "Education"),
        ("CIVICOPTION_HEALTHCARE", "Health Care"),
        ("CIVICOPTION_MILITARY", "Military"),
    ]
    civic_names = [
        ("CIVIC_DESPOTISM", "Despotism"),
        ("CIVIC_BARBARISM", "Barbarism"),
        ("CIVIC_TRIBALISM", "Tribalism"),
        ("CIVIC_DECENTRALIZATION", "Decentralization"),
        ("CIVIC_PAGANISM", "Paganism"),
        ("CIVIC_IGNORANCE", "Ignorance"),
        ("CIVIC_SHAMANISM", "Shamanism"),
        ("CIVIC_ROUGE", "Tribal Warfare"),
    ]

    def __init__(self):
        self.game = FakeGame()
        self.player = FakePlayer()
        self.leader = FakeLeader()
        self.civ = FakeInfo("CIVILIZATION_OTTOMAN", description="Ottoman Empire")

    def getGame(self):
        return self.game

    def getMap(self):
        return FakeMap()

    def getPlayer(self, index):
        return self.player

    def getLeaderHeadInfo(self, index):
        return self.leader

    def getCivilizationInfo(self, index):
        return self.civ

    def getNumTraitInfos(self):
        return 2

    def getTraitInfo(self, index):
        names = {0: "TRAIT_CREATIVE", 1: "TRAIT_PHILOSOPHICAL"}
        return FakeInfo(names[index])

    def getNumGameOptionInfos(self):
        return 2

    def getGameOptionInfo(self, index):
        return FakeInfo("GAMEOPTION_NO_TRADING", description="No Tech Trading")

    def getPlayerColorInfo(self, index):
        return FakePlayerColorInfo()

    def getColorInfo(self, index):
        return FakeColorInfo()

    def getEraInfo(self, index):
        return FakeInfo("ERA_DAWN_OF_MAN")

    def getHandicapInfo(self, index):
        return FakeInfo("HANDICAP_MONARCH", description="Monarch")

    def getGameSpeedInfo(self, index):
        return FakeInfo("GAMESPEED_EPIC", description="Epic")

    def getNumCivicOptionInfos(self):
        return len(self.civic_option_names)

    def getCivicOptionInfo(self, index):
        type_name, description = self.civic_option_names[index]
        return FakeInfo(type_name, description=description)

    def getCivicInfo(self, index):
        type_name, description = self.civic_names[index // 6]
        return FakeInfo(type_name, description=description)

    def getReligionInfo(self, index):
        if index == 3:
            return FakeInfo("RELIGION_JUDAISM", description="Judaism")
        return FakeInfo("RELIGION_NONE", description="")

    def getNumBuildingInfos(self):
        return 500

    def getBuildingInfo(self, index):
        if index == self.shrine_index:
            return FakeBuildingInfo(holy_city=3)
        return FakeBuildingInfo(holy_city=-1)

    def getInfoTypeForString(self, name):
        return self.ap_index if name == "DIPLOVOTE_POPE" else -1


def load_plugin():
    stub = types.ModuleType("CvPythonExtensions")
    stub.CyGlobalContext = FakeGC
    stub.InputTypes = types.SimpleNamespace(KB_I=18)
    sys.modules["CvPythonExtensions"] = stub

    spec = importlib.util.spec_from_file_location(PLUGIN.stem, PLUGIN)
    module = importlib.util.module_from_spec(spec)
    sys.modules[PLUGIN.stem] = module
    spec.loader.exec_module(module)

    bug_stub = types.ModuleType("BugEventManager")
    bug_stub.g_eventManager = None
    sys.modules["BugEventManager"] = bug_stub
    return module


def test_runtime(module) -> None:
    sample = {
        "title": u"Süleyman\n\"Tenochtitlán\"\x01",
        "list": [1, True, None, 1.5],
        "nested": {"b": u"café", "a": 2},
    }
    encoded = module._dumps(sample)
    decoded = json.loads(encoded)
    assert decoded == sample, decoded
    assert "\\u0001" in encoded
    print("  OK: JSON serializer round-trip (UTF-8 + control chars)")

    with tempfile.TemporaryDirectory(prefix="civ4-info-bar-") as tmp:
        target = Path(tmp) / "nested" / "gamestate.json"
        assert module._atomic_write(str(target), module._dumps({"ok": True}))
        assert json.loads(target.read_text(encoding="utf-8")) == {"ok": True}
        assert not (Path(tmp) / "nested" / "gamestate.json.tmp").exists()
        print("  OK: atomic write + auto-created directory")

        module.LIVE_DATA_DIR = tmp
        module.ENABLED = True
        assert module.writeSnapshot()
        snapshot = json.loads((Path(tmp) / "gamestate.json").read_text(encoding="utf-8"))

        meta = snapshot["meta"]
        identity = snapshot["identity"]
        assert meta["schemaVersion"] == 1
        assert meta["turn"] == 143, meta  # getGameTurn() is 0-based
        assert meta["yearText"] == "9950 BC", meta
        assert meta["campaignId"] == "leader_suleyman__civ_ottoman__earth18civs__epic__-10000", meta
        assert identity["leaderName"] == "Süleyman", identity
        assert identity["civName"] == "Ottoman Empire", identity
        assert identity["traits"] == ["trait_creative", "trait_philosophical"], identity
        assert identity["difficulty"] == "Monarch", identity
        assert identity["gameSpeed"] == "Epic", identity
        assert identity["mapScript"] == "Earth18Civs", identity
        assert identity["gameOptions"] == ["No Tech Trading"], identity
        assert identity["eraKey"] == "era_dawn_of_man", identity
        assert identity["civColorHex"] == "#6D7A3A", identity
        print("  OK: meta + identity collectors (accented names preserved)")

        civics = snapshot["civics"]
        assert civics["inAnarchy"] is False, civics
        assert civics["anarchyTurns"] == 0, civics
        assert len(civics["categories"]) == 8, civics
        assert civics["categories"][0] == {
            "categoryKey": "civicoption_government",
            "categoryName": "Government",
            "civicKey": "civic_despotism",
            "civicName": "Despotism",
        }, civics["categories"][0]
        assert civics["categories"][7]["categoryName"] == "Military", civics["categories"][7]
        assert civics["categories"][7]["civicKey"] == "civic_rouge", civics["categories"][7]
        assert civics["categories"][7]["civicName"] == "Tribal Warfare", civics["categories"][7]

        religion = snapshot["religion"]
        assert religion["stateReligionKey"] == "religion_judaism", religion
        assert religion["stateReligionName"] == "Judaism", religion
        assert religion["ownsHolyCity"] is True, religion
        assert religion["ownsShrine"] is True, religion
        assert religion["isApResident"] is True, religion

        golden_age = snapshot["economy"]["goldenAge"]
        assert golden_age == {
            "isActive": True,
            "turnsRemaining": 12,
            "gpRequiredForNext": 300,
        }, golden_age
        print("  OK: civics (8 categories), religion badges and golden age")
        # Phase 3: every contracted section must be present and non-crashing.
        for section in ("economy", "tech", "diplomacy", "demographics", "cities", "greatPeopleAndWonders", "military"):
            assert section in snapshot, "missing section: " + section
            assert isinstance(snapshot[section], dict), section + " is not a dict"
        assert "goldenAge" in snapshot["economy"], snapshot["economy"]
        assert "rivals" in snapshot["diplomacy"], snapshot["diplomacy"]
        assert "metrics" in snapshot["demographics"], snapshot["demographics"]
        assert "featured" in snapshot["cities"], snapshot["cities"]
        assert "gpCandidates" in snapshot["greatPeopleAndWonders"], snapshot["greatPeopleAndWonders"]
        assert "topUnits" in snapshot["military"], snapshot["military"]
        print("  OK: Phase 3 sections present and non-crashing")


        # Anarchy / no state religion / no golden age must degrade cleanly.
        FakeGC.anarchy = True
        FakeGC.religion = -1
        FakeGC.golden_age = False
        FakeGC.has_shrine = False
        assert module.writeSnapshot()
        fallback = json.loads((Path(tmp) / "gamestate.json").read_text(encoding="utf-8"))
        assert fallback["civics"]["inAnarchy"] is True, fallback["civics"]
        assert fallback["civics"]["anarchyTurns"] == 3, fallback["civics"]
        assert fallback["religion"]["stateReligionKey"] == "", fallback["religion"]
        assert fallback["religion"]["ownsHolyCity"] is False, fallback["religion"]
        assert fallback["religion"]["ownsShrine"] is False, fallback["religion"]
        assert fallback["religion"]["isApResident"] is True, fallback["religion"]
        assert fallback["economy"]["goldenAge"]["isActive"] is False, fallback["economy"]
        assert fallback["economy"]["goldenAge"]["turnsRemaining"] == 0, fallback["economy"]
        print("  OK: anarchy / no-state-religion fallbacks degrade cleanly")


def main() -> int:
    print("Verifying %s" % PLUGIN)
    check_python24_syntax(PLUGIN.read_text(encoding="utf-8"), PLUGIN)
    module = load_plugin()
    test_runtime(module)
    print("Exporter verification PASSED")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except VerifyError as error:
        print("FAILED: %s" % error, file=sys.stderr)
        sys.exit(1)
