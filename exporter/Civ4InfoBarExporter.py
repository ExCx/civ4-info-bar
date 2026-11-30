# -*- coding: utf-8 -*-
"""
Civ4InfoBarExporter.py - BUG Mod plugin for the Civ IV info bar.

STRICT PYTHON 2.4 (Civ IV embedded interpreter).  This file deliberately avoids:
  - json / collections / other newer stdlib modules
  - with statements, f-strings, ternary expressions, set/dict comprehensions
  - "except Exception as e" (Python 2.4 requires the old syntax)
  - combined try/except/finally blocks

It also obeys the project rules:
  - stateless: no turn history is kept in game memory
  - zero lag: a full snapshot is written only on BeginActivePlayerTurn,
    EndPlayerTurn, or the manual Ctrl+Shift+I hotkey
  - atomic writes with a Windows file-lock guard (never raises into Civ IV)
  - every collector has its own error boundary
  - it is a standalone BUG module; the deploy script registers it, no AND2
    game files are modified by this plugin itself

Phase 2 emits `meta`, `identity`, `civics`, `religion` and
`economy.goldenAge`.  Later phases add the remaining sections of the JSON data
contract (tech, diplomacy, cities, military, history, events).
"""

import os
import time

from CvPythonExtensions import *

SCHEMA_VERSION = 1
SNAPSHOT_FILENAME = "gamestate.json"
TITLE_SUFFIX = ".tmp"
DEFAULT_CIV_COLOR = "#C8A253"


# ---------------------------------------------------------------------------
# Generated config (written by deploy.py from .env).  Fail closed if absent.
# ---------------------------------------------------------------------------
try:
    import Civ4InfoBarExporterConfig as _config
    LIVE_DATA_DIR = _config.LIVE_DATA_DIR
    ENABLED = getattr(_config, "ENABLED", True)
except:
    LIVE_DATA_DIR = ""
    ENABLED = False


# ---------------------------------------------------------------------------
# Python 2.4 / 3.x compatible type helpers (kept simple so this file can be
# syntax-checked and unit-tested under Python 3 in WSL).
# ---------------------------------------------------------------------------
try:
    _integer_types = (int, long)
except NameError:
    _integer_types = (int,)

_unicode_type = type(u"")
_string_types = (str, _unicode_type)

_JSON_ESCAPES = {
    u"\\": u"\\\\",
    u'"': u'\\"',
    u"\b": u"\\b",
    u"\f": u"\\f",
    u"\n": u"\\n",
    u"\r": u"\\r",
    u"\t": u"\\t",
}


def _to_unicode(value):
    """Return a unicode value without ever raising on odd SWIG return types."""
    if value is None:
        return u""
    if isinstance(value, _unicode_type):
        return value
    if isinstance(value, str):
        try:
            return value.decode("utf-8")
        except:
            try:
                return value.decode("latin-1")
            except:
                return u""
    try:
        return unicode(value)
    except:
        try:
            return _unicode_type(value)
        except:
            return u""


def _json_string(value):
    """Escape a value as a JSON string and return unicode text."""
    text = _to_unicode(value)
    parts = []
    for ch in text:
        escaped = _JSON_ESCAPES.get(ch)
        if escaped is not None:
            parts.append(escaped)
        elif ord(ch) < 32:
            parts.append(u"\\u%04x" % ord(ch))
        else:
            parts.append(ch)
    return u'"' + u"".join(parts) + u'"'


def _json_number(value):
    try:
        # NaN / Infinity are not legal JSON.
        if value != value or value == float("inf") or value == float("-inf"):
            return u"null"
    except:
        return u"null"
    return _to_unicode(repr(value))


def _dumps(value):
    """Tiny self-contained JSON serializer (no `json` module in Python 2.4)."""
    if value is None:
        return u"null"
    if isinstance(value, bool):
        if value:
            return u"true"
        return u"false"
    if isinstance(value, _integer_types):
        return _to_unicode(str(value).rstrip("L"))
    if isinstance(value, float):
        return _json_number(value)
    if isinstance(value, _string_types):
        return _json_string(value)
    if isinstance(value, (list, tuple)):
        parts = []
        for item in value:
            parts.append(_dumps(item))
        return u"[" + u",".join(parts) + u"]"
    if isinstance(value, dict):
        parts = []
        keys = value.keys()
        try:
            keys = sorted(keys)
        except:
            pass
        for key in keys:
            parts.append(_json_string(key) + u":" + _dumps(value[key]))
        return u"{" + u",".join(parts) + u"}"
    return _json_string(value)


# ---------------------------------------------------------------------------
# Diagnostics and error boundaries
# ---------------------------------------------------------------------------
def _log(message):
    """Append a line to a sidecar log; never raises into Civ IV."""
    try:
        if not LIVE_DATA_DIR:
            return
        path = os.path.join(LIVE_DATA_DIR, "exporter.log")
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        line = stamp + " " + str(message) + "\n"
        handle = open(path, "ab")
        try:
            handle.write(line.encode("utf-8", "replace"))
        finally:
            handle.close()
    except:
        pass


def _exc_text():
    try:
        import sys
        return str(sys.exc_info()[1])
    except:
        return "unknown error"


def _safe_collect(name, function, default):
    """Isolate every collector so one AND2 quirk cannot break BUG Mod."""
    try:
        value = function()
        if value is None:
            return default
        return value
    except:
        _log("collector '%s' failed: %s" % (name, _exc_text()))
        return default


def _atomic_write(path, text):
    """Write to .tmp, fsync, then rename. Windows lock failures are skipped."""
    try:
        directory = os.path.dirname(path)
        if directory and not os.path.isdir(directory):
            os.makedirs(directory)
    except:
        return False

    tmp_path = path + TITLE_SUFFIX
    try:
        handle = open(tmp_path, "wb")
        try:
            handle.write(text.encode("utf-8", "replace"))
            handle.flush()
            os.fsync(handle.fileno())
        finally:
            handle.close()
    except:
        return False

    try:
        os.rename(tmp_path, path)
        return True
    except:
        # Windows often refuses rename-over-existing; try remove-then-rename.
        try:
            if os.path.exists(path):
                os.remove(path)
            os.rename(tmp_path, path)
            return True
        except:
            # Leave the .tmp file for diagnostics; never raise into the game.
            return False


# ---------------------------------------------------------------------------
# Small Civ IV API helpers
# ---------------------------------------------------------------------------
def _context():
    return CyGlobalContext()


def _type_of(info):
    try:
        return info.getType()
    except:
        return ""


def _description(info):
    if info is None:
        return ""
    try:
        text = info.getDescription()
        if text:
            return _to_unicode(text)
    except:
        pass
    try:
        text = info.getName()
        if text:
            return _to_unicode(text)
    except:
        pass
    return _to_unicode(_type_of(info))


def _slug(value):
    text = _to_unicode(value).lower()
    parts = []
    for ch in text:
        code = ord(ch)
        if (code >= 97 and code <= 122) or (code >= 48 and code <= 57) or ch == u"_":
            parts.append(ch)
        else:
            parts.append(u"_")
    result = u"".join(parts)
    while u"__" in result:
        result = result.replace(u"__", u"_")
    return result.strip(u"_")


def _civ_key(value):
    """Normalize CIVILIZATION_X -> civ_x (matches the asset manifest keys)."""
    key = _slug(value)
    if key.startswith(u"civilization_"):
        return u"civ_" + key[len(u"civilization_"):]
    return key


def _format_year(year):
    try:
        value = int(year)
    except:
        return _to_unicode(year)
    if value < 0:
        return u"%d BC" % (-value)
    return u"%d AD" % value


def _byte(value):
    value = int(value)
    if value < 0:
        value = 0
    if value > 255:
        value = 255
    return value


def _color_hex(red, green, blue):
    try:
        values = [float(red), float(green), float(blue)]
    except:
        return DEFAULT_CIV_COLOR
    # NiColorA components are 0..1 floats; some AND2 bindings return bytes.
    if values[0] <= 1.0 and values[1] <= 1.0 and values[2] <= 1.0:
        scaled = []
        for value in values:
            scaled.append(value * 255)
        values = scaled
    return "#%02X%02X%02X" % (_byte(values[0]), _byte(values[1]), _byte(values[2]))


# ---------------------------------------------------------------------------
# Meta collector
# ---------------------------------------------------------------------------
def _collect_turn(game):
    # getGameTurn() is 0-based; the in-game "Turn N" display is +1.
    try:
        return int(game.getGameTurn()) + 1
    except:
        pass
    try:
        return int(game.getElapsedGameTurns())
    except:
        return -1


def _collect_year(game):
    # CyGame has no getYear(). getGameTurnYear() is the current turn's year.
    try:
        return int(game.getGameTurnYear())
    except:
        pass
    try:
        return int(game.getTurnYear(int(game.getGameTurn())))
    except:
        return -1


def _collect_start_year(game):
    try:
        return int(game.getStartYear())
    except:
        return 0


def _collect_map_script(gc, game):
    # CyGame has no getMapScriptName(); CyMap does.
    try:
        value = gc.getMap().getMapScriptName()
        if value:
            return _to_unicode(value)
    except:
        pass
    try:
        value = game.getReplayInfo().getMapScriptName()
        if value:
            return _to_unicode(value)
    except:
        pass
    return u"Unknown"


def _collect_meta():
    gc = _context()
    game = gc.getGame()

    i_player = game.getActivePlayer()
    if i_player is None or int(i_player) < 0:
        # No active player yet (game setup / observer): emit a harmless stub.
        turn = _safe_collect("meta.turn", lambda: _collect_turn(game), -1)
        year = _safe_collect("meta.year", lambda: _collect_year(game), -1)
        return {
            "schemaVersion": SCHEMA_VERSION,
            "campaignId": "",
            "turn": turn,
            "yearText": _format_year(year),
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }

    player = gc.getPlayer(int(i_player))
    leader = gc.getLeaderHeadInfo(player.getLeaderType())
    civ = gc.getCivilizationInfo(player.getCivilizationType())

    leader_key = _slug(_type_of(leader))
    civ_key = _civ_key(_type_of(civ))
    map_script = _safe_collect("meta.mapScript", lambda: _collect_map_script(gc, game), u"Unknown")
    game_speed = _safe_collect("meta.gameSpeed", lambda: _collect_speed(gc, game), u"Normal")
    start_year = _safe_collect("meta.startYear", lambda: _collect_start_year(game), 0)
    turn = _safe_collect("meta.turn", lambda: _collect_turn(game), -1)
    year = _safe_collect("meta.year", lambda: _collect_year(game), -1)

    campaign_id = u"__".join([
        leader_key,
        civ_key,
        _slug(map_script),
        _slug(game_speed),
        _to_unicode(str(start_year)),
    ])

    return {
        "schemaVersion": SCHEMA_VERSION,
        "campaignId": campaign_id,
        "turn": turn,
        "yearText": _format_year(year),
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


# ---------------------------------------------------------------------------
# Identity collector
# ---------------------------------------------------------------------------
def _collect_leader(civ_gc, player):
    return civ_gc.getLeaderHeadInfo(player.getLeaderType())


def _collect_civ(civ_gc, player):
    return civ_gc.getCivilizationInfo(player.getCivilizationType())


def _collect_traits(civ_gc, leader):
    traits = []
    try:
        count = int(civ_gc.getNumTraitInfos())
    except:
        count = 0
    for index in range(count):
        try:
            # CvLeaderHeadInfo exposes hasTrait(i), not getTrait(i).
            if not leader.hasTrait(index):
                continue
            key = _slug(_type_of(civ_gc.getTraitInfo(index)))
            if key:
                traits.append(key)
        except:
            continue
    return traits


def _collect_civ_color(civ_gc, player, civ):
    # PlayerColorInfo -> ColorTypePrimary -> CvColorInfo.getColor() -> NiColorA.
    try:
        color_index = int(player.getPlayerColor())
        color_type = int(civ_gc.getPlayerColorInfo(color_index).getColorTypePrimary())
        color = civ_gc.getColorInfo(color_type).getColor()
        red = getattr(color, "r", None)
        green = getattr(color, "g", None)
        blue = getattr(color, "b", None)
        if red is None:
            red, green, blue = color[0], color[1], color[2]
        return _color_hex(red, green, blue)
    except:
        pass
    # Fallback: the player's text-color channels are already 0..255 bytes.
    try:
        return _color_hex(
            player.getPlayerTextColorR(),
            player.getPlayerTextColorG(),
            player.getPlayerTextColorB(),
        )
    except:
        return DEFAULT_CIV_COLOR


def _collect_era(civ_gc, player):
    era = -1
    try:
        era = int(player.getEra())
    except:
        era = -1
    if era < 0:
        try:
            era = int(player.getCurrentEra())
        except:
            era = -1
    if era < 0:
        return ""
    return _slug(_type_of(civ_gc.getEraInfo(era)))


def _collect_difficulty(civ_gc, game, player):
    # Difficulty is a HandicapInfo in Civ IV (there is no getDifficultyInfo).
    try:
        return _description(civ_gc.getHandicapInfo(game.getHandicapType()))
    except:
        try:
            return _description(civ_gc.getHandicapInfo(player.getHandicapType()))
        except:
            return u"N/A"


def _collect_speed(civ_gc, game):
    # CyGame exposes getGameSpeedType(), not getGameSpeed().
    try:
        return _description(civ_gc.getGameSpeedInfo(game.getGameSpeedType()))
    except:
        return u"N/A"


def _collect_game_options(civ_gc, game):
    options = []
    try:
        count = int(civ_gc.getNumGameOptionInfos())
    except:
        count = 0
    for index in range(count):
        try:
            if not game.isOption(index):
                continue
            label = _description(civ_gc.getGameOptionInfo(index))
            if label:
                options.append(label)
        except:
            continue
    return options


def _collect_identity():
    gc = _context()
    game = gc.getGame()
    i_player = game.getActivePlayer()
    if i_player is None or int(i_player) < 0:
        return {}

    player = gc.getPlayer(int(i_player))
    leader = _safe_collect("identity.leader", lambda: _collect_leader(gc, player), None)
    civ = _safe_collect("identity.civ", lambda: _collect_civ(gc, player), None)

    # CvInfo has getDescription(), not getName().
    leader_name = _safe_collect("identity.leaderName", lambda: _description(leader), u"N/A")
    civ_name = _safe_collect("identity.civName", lambda: _description(civ), u"N/A")

    return {
        "leaderKey": _safe_collect("identity.leaderKey", lambda: _slug(_type_of(leader)), ""),
        "leaderName": leader_name,
        "civKey": _safe_collect("identity.civKey", lambda: _civ_key(_type_of(civ)), ""),
        "civName": civ_name,
        "civColorHex": _safe_collect("identity.civColorHex", lambda: _collect_civ_color(gc, player, civ), DEFAULT_CIV_COLOR),
        "eraKey": _safe_collect("identity.eraKey", lambda: _collect_era(gc, player), ""),
        "traits": _safe_collect("identity.traits", lambda: _collect_traits(gc, leader), []),
        "difficulty": _safe_collect("identity.difficulty", lambda: _collect_difficulty(gc, game, player), u"N/A"),
        "gameSpeed": _safe_collect("identity.gameSpeed", lambda: _collect_speed(gc, game), u"N/A"),
        "mapScript": _safe_collect("identity.mapScript", lambda: _collect_map_script(gc, game), u"Unknown"),
        "gameOptions": _safe_collect("identity.gameOptions", lambda: _collect_game_options(gc, game), []),
    }


# ---------------------------------------------------------------------------
# Shared active-player helpers
# ---------------------------------------------------------------------------
def _active_player(gc, game):
    try:
        index = game.getActivePlayer()
    except:
        return None
    if index is None:
        return None
    try:
        if int(index) < 0:
            return None
    except:
        return None
    return gc.getPlayer(int(index))


# ---------------------------------------------------------------------------
# Civics collector (AND2 has 8 civic categories, base BTS has 5)
# ---------------------------------------------------------------------------
def _collect_civics():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}

    categories = []
    try:
        count = int(gc.getNumCivicOptionInfos())
    except:
        count = 0
    for index in range(count):
        category_name = u""
        category_key = u""
        civic_key = u""
        civic_name = u"None"
        try:
            option = gc.getCivicOptionInfo(index)
            category_name = _description(option)
            category_key = _slug(_type_of(option))
        except:
            pass
        try:
            civic_index = int(player.getCivics(index))
            if civic_index >= 0:
                civic = gc.getCivicInfo(civic_index)
                civic_key = _slug(_type_of(civic))
                civic_name = _description(civic)
        except:
            pass
        categories.append({
            "categoryKey": category_key,
            "categoryName": category_name,
            "civicKey": civic_key,
            "civicName": civic_name,
        })

    in_anarchy = False
    anarchy_turns = 0
    try:
        in_anarchy = bool(player.isAnarchy())
    except:
        in_anarchy = False
    try:
        anarchy_turns = int(player.getAnarchyTurns())
    except:
        anarchy_turns = 0

    return {
        "inAnarchy": in_anarchy,
        "anarchyTurns": anarchy_turns,
        "categories": categories,
    }


# ---------------------------------------------------------------------------
# Religion collector
# ---------------------------------------------------------------------------
def _collect_ap_resident(gc, game, player):
    # Apostolic Palace resident = secretary general of DIPLOVOTE_POPE. The
    # return value is a TeamTypes index (-1 when the seat is vacant).
    try:
        vote_source = int(gc.getInfoTypeForString("DIPLOVOTE_POPE"))
        if vote_source < 0:
            return False
        secretary = int(game.getSecretaryGeneral(vote_source))
        if secretary < 0:
            return False
        return secretary == int(player.getTeam())
    except:
        return False


def _collect_owns_shrine(gc, player, religion_index):
    # CvBuildingInfo.getHolyCity() returns the religion whose shrine a
    # building is, so no building-type name matching is needed.
    try:
        count = int(gc.getNumBuildingInfos())
    except:
        count = 0
    for building_index in range(count):
        try:
            if int(gc.getBuildingInfo(building_index).getHolyCity()) != religion_index:
                continue
            if int(player.countNumBuildings(building_index)) > 0:
                return True
        except:
            continue
    return False


def _collect_religion():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}

    is_ap_resident = _safe_collect(
        "religion.isApResident",
        lambda: _collect_ap_resident(gc, game, player),
        False,
    )

    religion_index = -1
    try:
        religion_index = int(player.getStateReligion())
    except:
        religion_index = -1

    if religion_index < 0:
        return {
            "stateReligionKey": u"",
            "stateReligionName": u"",
            "ownsHolyCity": False,
            "ownsShrine": False,
            "isApResident": is_ap_resident,
        }

    info = _safe_collect("religion.info", lambda: gc.getReligionInfo(religion_index), None)
    return {
        "stateReligionKey": _safe_collect(
            "religion.stateReligionKey", lambda: _slug(_type_of(info)), u""
        ),
        "stateReligionName": _safe_collect(
            "religion.stateReligionName", lambda: _description(info), u""
        ),
        "ownsHolyCity": _safe_collect(
            "religion.ownsHolyCity", lambda: bool(player.hasHolyCity(religion_index)), False
        ),
        "ownsShrine": _safe_collect(
            "religion.ownsShrine", lambda: _collect_owns_shrine(gc, player, religion_index), False
        ),
        "isApResident": is_ap_resident,
    }


# ---------------------------------------------------------------------------
# Golden Age (Phase 2 needs it for the Left Anchor glow; Phase 3 expands
# the economy section around it)
# ---------------------------------------------------------------------------
def _collect_golden_age():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}

    is_active = False
    turns_remaining = 0
    gp_required = 0
    try:
        is_active = bool(player.isGoldenAge())
    except:
        is_active = False
    try:
        turns_remaining = int(player.getGoldenAgeTurns())
    except:
        turns_remaining = 0
    try:
        gp_required = int(player.greatPeopleThreshold(False))
    except:
        gp_required = 0

    return {
        "isActive": is_active,
        "turnsRemaining": turns_remaining,
        "gpRequiredForNext": gp_required,
    }


# ---------------------------------------------------------------------------
# Snapshot assembly and disk output
# ---------------------------------------------------------------------------
def build_snapshot():
    meta = _safe_collect("meta", _collect_meta, {"schemaVersion": SCHEMA_VERSION})
    identity = _safe_collect("identity", _collect_identity, {})
    civics = _safe_collect("civics", _collect_civics, {})
    religion = _safe_collect("religion", _collect_religion, {})
    golden_age = _safe_collect("economy.goldenAge", _collect_golden_age, {})
    return {
        "meta": meta,
        "identity": identity,
        "civics": civics,
        "religion": religion,
        "economy": {"goldenAge": golden_age},
    }


def writeSnapshot():
    """Write one full snapshot. Called only on turn boundaries / hotkey."""
    if not ENABLED or not LIVE_DATA_DIR:
        return False
    try:
        payload = build_snapshot()
        return _atomic_write(os.path.join(LIVE_DATA_DIR, SNAPSHOT_FILENAME), _dumps(payload))
    except:
        _log("writeSnapshot failed: %s" % _exc_text())
        return False


# ---------------------------------------------------------------------------
# BUG event handlers (registered from init())
# ---------------------------------------------------------------------------
def _event_manager():
    try:
        import BugEventManager
        return BugEventManager.g_eventManager
    except:
        return None


def onBeginActivePlayerTurn(argsList):
    try:
        writeSnapshot()
    except:
        _log("onBeginActivePlayerTurn failed: %s" % _exc_text())


def onEndPlayerTurn(argsList):
    # EndPlayerTurn fires for every civ; only the active player's snapshot
    # matters for the overlay (and avoids disk I/O during AI turns).
    try:
        active = int(_context().getGame().getActivePlayer())
        if len(argsList) > 1 and int(argsList[1]) != active:
            return
    except:
        return
    try:
        writeSnapshot()
    except:
        _log("onEndPlayerTurn failed: %s" % _exc_text())


def onKbdEvent(argsList):
    """Ctrl+Shift+I forces a snapshot without waiting for a turn boundary."""
    try:
        manager = _event_manager()
        if manager is None:
            return 0
        if int(argsList[0]) != int(manager.EventKeyDown):
            return 0
        if not (manager.bCtrl and manager.bShift):
            return 0
        if int(argsList[1]) == int(InputTypes.KB_I):
            if writeSnapshot():
                return 1
    except:
        pass
    return 0


def init():
    """Entry point referenced by <init module="Civ4InfoBarExporter"/>."""
    try:
        if not ENABLED or not LIVE_DATA_DIR:
            _log("exporter disabled: no LIVE_DATA_DIR configured")
            return
        manager = _event_manager()
        if manager is None:
            _log("BUG event manager unavailable")
            return
        manager.addEventHandler("BeginActivePlayerTurn", onBeginActivePlayerTurn)
        manager.addEventHandler("EndPlayerTurn", onEndPlayerTurn)
        manager.addEventHandler("kbdEvent", onKbdEvent)
        _log("registered (Ctrl+Shift+I forces a snapshot)")
    except:
        _log("init failed: %s" % _exc_text())
