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
EVENTS_FILENAME = "events.json"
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

def _iter_cities(player):
    """Iterate a player's cities using firstCity/nextCity (Python 2.4 safe)."""
    result = []
    try:
        (c, it) = player.firstCity(False)
        while c is not None:
            result.append(c)
            (c, it) = player.nextCity(it, False)
    except:
        try:
            for ci in range(int(player.getNumCities())):
                cc = player.getCity(ci)
                if cc is not None:
                    result.append(cc)
        except:
            pass
    return result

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


# Phase 3 module-level state (minimal, bounded; not turn history/sparklines).
_KNOWN_TECHS = []
_PREV_WORST_ENEMY = {}
_RECENT_TECHS = []
_KNOWN_PERSISTED = False
_PREV_RESEARCH = None
_LAST_TURN = None


def _met_player_ids(gc, game, player):
    result = []
    try:
        active_team = int(player.getTeam())
    except:
        return result
    count = 64
    try:
        n = int(gc.getGame().getNumPlayers())
        if n > 0:
            count = n
    except:
        pass
    for pid in range(count):
        try:
            other = gc.getPlayer(pid)
        except:
            continue
        if other is None:
            continue
        try:
            if not other.isAlive():
                continue
        except:
            continue
        try:
            if pid == int(game.getActivePlayer()):
                continue
        except:
            continue
        try:
            if not gc.getTeam(active_team).isHasMet(other.getTeam()):
                continue
        except:
            continue
        try:
            if other.isBarbarian():
                continue
        except:
            pass
        try:
            if other.isMinorCiv():
                continue
        except:
            pass
        result.append((pid, other))
    return result


def _leader_key(player):
    gc = _context()
    try:
        info = gc.getLeaderHeadInfo(player.getLeaderType())
        return _slug(_type_of(info))
    except:
        return u""


def _civ_key_of_player(player):
    gc = _context()
    try:
        info = gc.getCivilizationInfo(player.getCivilizationType())
        return _slug(_type_of(info))
    except:
        return u""


def _attitude_name(value):
    names = ["Furious", "Annoyed", "Cautious", "Pleased", "Friendly"]
    try:
        v = int(value)
        if 0 <= v < len(names):
            return names[v]
    except:
        pass
    return u"Unknown"


def _max_or_none(vals):
    if vals:
        return max(vals)
    return None

def _prio(flag):
    if flag:
        return 0
    return 1

def _collect_economy():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}
    science_pct = 0
    gold_pct = 0
    culture_pct = 0
    espionage_pct = 0
    try:
        science_pct = int(player.getCommercePercent(CommerceTypes.COMMERCE_RESEARCH))
    except:
        science_pct = 0
    try:
        gold_pct = int(player.getCommercePercent(CommerceTypes.COMMERCE_GOLD))
    except:
        gold_pct = 0
    try:
        culture_pct = int(player.getCommercePercent(CommerceTypes.COMMERCE_CULTURE))
    except:
        culture_pct = 0
    try:
        espionage_pct = int(player.getCommercePercent(CommerceTypes.COMMERCE_ESPIONAGE))
    except:
        espionage_pct = 0

    current_gold = 0
    net_gpt = 0
    try:
        current_gold = int(player.getGold())
    except:
        current_gold = 0
    try:
        net_gpt = int(player.calculateGoldRate())
    except:
        net_gpt = 0
    # Runway = turns until the treasury hits zero at the current loss rate.
    # Only meaningful while losing gold; null means the treasury isn't shrinking.
    runway = None
    if net_gpt < 0:
        try:
            runway = max(0, current_gold) // (-net_gpt)
        except:
            runway = None

    beakers = 0
    culture_rate = 0
    espionage_rate = 0
    try:
        beakers = int(player.getCommerceRate(CommerceTypes.COMMERCE_RESEARCH))
    except:
        beakers = 0
    try:
        culture_rate = int(player.getCommerceRate(CommerceTypes.COMMERCE_CULTURE))
    except:
        culture_rate = 0
    try:
        espionage_rate = int(player.getCommerceRate(CommerceTypes.COMMERCE_ESPIONAGE))
    except:
        espionage_rate = 0

    return {
        "sliders": {
            "science": science_pct,
            "gold": gold_pct,
            "culture": culture_pct,
            "espionage": espionage_pct,
        },
        "treasury": {
            "currentGold": current_gold,
            "netGpt": net_gpt,
            "runwayTurns": runway,
        },
        "yields": {
            "beakers": beakers,
            "culture": culture_rate,
            "espionage": espionage_rate,
        },
        "goldenAge": _collect_golden_age(),
    }




def _recent_techs_path():
    try:
        return os.path.join(LIVE_DATA_DIR, "recent_techs.json")
    except:
        return None


def _load_recent_techs():
    global _RECENT_TECHS
    path = _recent_techs_path()
    if not path:
        return
    try:
        import os as _os
        if not _os.path.exists(path):
            return
        f = open(path, "r")
        raw = f.read()
        f.close()
        # Tiny parser: expect {"techs":[int,...]}
        idx = raw.find('"techs"')
        if idx < 0:
            return
        start = raw.find('[', idx)
        end = raw.find(']', start)
        if start < 0 or end < 0:
            return
        nums = raw[start+1:end].split(',')
        for n in nums:
            n = n.strip()
            if n:
                try:
                    ti = int(n)
                    if ti not in _RECENT_TECHS:
                        _RECENT_TECHS.append(ti)
                except:
                    pass
        while len(_RECENT_TECHS) > 3:
            _RECENT_TECHS.pop()
    except:
        pass


def _save_recent_techs():
    path = _recent_techs_path()
    if not path:
        return
    try:
        import os as _os
        dname = os.path.dirname(path)
        if dname and not _os.path.exists(dname):
            try:
                _os.makedirs(dname)
            except:
                pass
    except:
        pass
    try:
        f = open(path, "w")
        parts = []
        for x in _RECENT_TECHS:
            parts.append(str(x))
        f.write('{"techs":[' + ",".join(parts) + ']}')
        f.close()
    except:
        pass



def _known_techs_path():
    try:
        return os.path.join(LIVE_DATA_DIR, "known_techs.json")
    except:
        return None


def _load_known_techs():
    global _KNOWN_TECHS, _KNOWN_PERSISTED
    path = _known_techs_path()
    if not path:
        _KNOWN_PERSISTED = False
        return False
    try:
        import os as _os
        if not _os.path.exists(path):
            _KNOWN_PERSISTED = False
            return False
        f = open(path, "r")
        raw = f.read()
        f.close()
        idx = raw.find('[')
        end = raw.rfind(']')
        if idx < 0 or end < 0:
            _KNOWN_PERSISTED = False
            return False
        nums = raw[idx+1:end].split(',')
        loaded = []
        for n in nums:
            n = n.strip()
            if n:
                try:
                    loaded.append(int(n))
                except:
                    pass
        _KNOWN_TECHS[:] = loaded
        _KNOWN_PERSISTED = True
        return True
    except:
        _KNOWN_PERSISTED = False
        return False


def _save_known_techs():
    path = _known_techs_path()
    if not path:
        return
    try:
        import os as _os
        dname = _os.path.dirname(path)
        if dname and not _os.path.exists(dname):
            try:
                _os.makedirs(dname)
            except:
                pass
        f = open(path, "w")
        parts = []
        for x in _KNOWN_TECHS:
            parts.append(str(x))
        f.write('[' + ",".join(parts) + ']')
        f.close()
    except:
        pass

def _collect_tech():
    global _KNOWN_TECHS, _RECENT_TECHS, _KNOWN_PERSISTED
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}
    team = None
    try:
        team = gc.getTeam(player.getTeam())
    except:
        team = None

    current_key = u""
    current_name = u""
    progress_pct = 0
    turns_left = None
    try:
        tech_index = int(player.getCurrentResearch())
        if tech_index >= 0:
            info = gc.getTechInfo(tech_index)
            current_key = _slug(_type_of(info))
            current_name = _description(info)
            if team is not None:
                try:
                    cost = int(team.getResearchCost(tech_index))
                    prog = int(team.getResearchProgress(tech_index))
                    if cost > 0:
                        progress_pct = int((prog * 100) / cost)
                except:
                    progress_pct = 0
            try:
                turns_left = int(player.getResearchTurnsLeft(tech_index, False))
            except:
                turns_left = None
    except:
        pass

    now_known = []
    try:
        num_techs = int(gc.getNumTechInfos())
    except:
        num_techs = 0
    for ti in range(num_techs):
        try:
            if team is not None and team.hasTech(ti):
                now_known.append(ti)
        except:
            continue

    global _PREV_RESEARCH, _LAST_TURN
    # Detect save reload: turn went backwards.
    try:
        cur_turn = int(_context().getGame().getGameTurn())
    except:
        cur_turn = None
    if cur_turn is not None and _LAST_TURN is not None and cur_turn < _LAST_TURN:
        _KNOWN_TECHS[:] = []
        _RECENT_TECHS[:] = []
        _PREV_RESEARCH = None
    if cur_turn is not None:
        _LAST_TURN = cur_turn

    # Persist recent techs across sessions.
    _load_recent_techs()
    first_run = (not _KNOWN_PERSISTED)
    _load_known_techs()

    # Detect a just-completed research: previous research tech is now known.
    try:
        if _PREV_RESEARCH is not None and _PREV_RESEARCH >= 0:
            if team is not None and team.hasTech(_PREV_RESEARCH):
                if _PREV_RESEARCH not in _RECENT_TECHS:
                    _RECENT_TECHS.insert(0, _PREV_RESEARCH)
                while len(_RECENT_TECHS) > 3:
                    _RECENT_TECHS.pop()
    except:
        pass

    # Diff-based detection for traded/acquired techs (skip on first run).
    if not first_run:
        new_acquired = []
        for ti in now_known:
            if _KNOWN_TECHS and ti not in _KNOWN_TECHS:
                new_acquired.append(ti)
        if _KNOWN_TECHS:
            for ti in new_acquired:
                if ti not in _RECENT_TECHS:
                    _RECENT_TECHS.insert(0, ti)
            while len(_RECENT_TECHS) > 3:
                _RECENT_TECHS.pop()

    _KNOWN_TECHS[:] = list(now_known)
    _save_known_techs()

    try:
        current_research = int(player.getCurrentResearch())
    except:
        current_research = -1
    _PREV_RESEARCH = current_research

    _save_recent_techs()

    recent_completed = []
    for ti in _RECENT_TECHS:
        try:
            info = gc.getTechInfo(ti)
            recent_completed.append({
                "techKey": _slug(_type_of(info)),
                "techName": _description(info),
            })
        except:
            continue

    monopoly = []
    met_teams = []
    try:
        for pid, other in _met_player_ids(gc, game, player):
            met_teams.append(int(other.getTeam()))
    except:
        pass
    if met_teams:
        for ti in now_known:
            is_mono = True
            for mt in met_teams:
                try:
                    if gc.getTeam(mt).hasTech(ti):
                        is_mono = False
                        break
                except:
                    continue
            if is_mono:
                try:
                    info = gc.getTechInfo(ti)
                    monopoly.append(_slug(_type_of(info)))
                except:
                    continue

    tradeable = []
    try:
        for pid, other in _met_player_ids(gc, game, player):
            if other is None:
                continue
            other_team = None
            try:
                other_team = gc.getTeam(other.getTeam())
            except:
                continue
            for ti in range(num_techs):
                try:
                    if team is not None and team.hasTech(ti):
                        continue
                    if other_team is None or not other_team.hasTech(ti):
                        continue
                except:
                    continue
                can_trade = False
                try:
                    trade_data = TradeData()
                    trade_data.ItemType = TradeableItems.TRADE_TECHNOLOGIES
                    trade_data.iData = ti
                    if player.canTradeItem(other.getID(), trade_data, False):
                        denial = player.getTradeDenial(other.getID(), trade_data)
                        if int(denial) == 0:
                            can_trade = True
                except:
                    can_trade = False
                if can_trade:
                    try:
                        info = gc.getTechInfo(ti)
                        key = _slug(_type_of(info))
                        if key not in tradeable:
                            tradeable.append(key)
                    except:
                        continue
    except:
        pass

    return {
        "current": {
            "techKey": current_key,
            "techName": current_name,
            "progressPct": progress_pct,
            "turnsLeft": turns_left,
        },
        "recentCompleted": recent_completed,
        "monopolyTechs": monopoly,
        "tradeableFromAi": tradeable,
    }


def _score_ranks(gc, game, player):
    """Score rank among the active player + met civs (what the in-game
    scoreboard shows). 1 = highest; ties share a rank (1, 2, 2, 4).

    Returns ({playerId: rank}, number of ranked civs). Never uses the engine's
    global getRankPlayer: it covers unmet civs (spoiler) and unused slots."""
    entries = []
    try:
        me = int(player.getID())
        entries.append((int(game.getPlayerScore(me)), me))
    except:
        pass
    for pair in _met_player_ids(gc, game, player):
        try:
            entries.append((int(game.getPlayerScore(int(pair[0]))), int(pair[0])))
        except:
            continue
    scores = []
    for entry in entries:
        scores.append(entry[0])
    ranks = {}
    for entry in entries:
        higher = 0
        for other in scores:
            if other > entry[0]:
                higher += 1
        ranks[entry[1]] = higher + 1
    return ranks, len(entries)


def _collect_diplomacy():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {"rivals": []}
    active_team = None
    try:
        active_team = int(player.getTeam())
    except:
        active_team = None

    score_rank_map, ranked_count = _score_ranks(gc, game, player)

    # worst enemy name of active player
    worst_enemy_name = u""
    try:
        worst_enemy_name = player.getWorstEnemyName()
    except:
        worst_enemy_name = u""

    rivals = []
    met_list = _met_player_ids(gc, game, player)

    # name -> leaderKey map for worst enemy resolution
    name_to_key = {}

    for pid, other in met_list:
        if other is None:
            continue
        try:
            if int(other.getTeam()) == active_team:
                continue
        except:
            continue

        attitude = _attitude_name(other.AI_getAttitude(player.getID()))

        is_at_war = False
        try:
            is_at_war = bool(gc.getTeam(active_team).isAtWar(other.getTeam()))
        except:
            is_at_war = False

        vassal_of = None
        try:
            if gc.getTeam(other.getTeam()).isAVassal():
                for t in range(64):
                    try:
                        if gc.getTeam(t).isVassal(other.getTeam()):
                            for mp in range(64):
                                try:
                                    mp_obj = gc.getPlayer(mp)
                                    if mp_obj is not None and int(mp_obj.getTeam()) == t and mp_obj.isAlive():
                                        vassal_of = mp
                                        break
                                except:
                                    continue
                            break
                    except:
                        continue
        except:
            vassal_of = None

        is_neighbor = False
        try:
            active_area = None
            try:
                ac = player.getCapitalCity()
                if ac is not None:
                    active_area = ac.area().getID()
            except:
                active_area = None
            rc = other.getCapitalCity()
            if rc is not None and active_area is not None:
                try:
                    if rc.area().getID() == active_area:
                        is_neighbor = True
                except:
                    is_neighbor = False
        except:
            is_neighbor = False

        lk = _leader_key(other)
        name_to_key[lk] = lk
        # map by leader name for worst enemy resolution
        try:
            lname = _description(gc.getLeaderHeadInfo(other.getLeaderType()))
            name_to_key[lname] = lk
        except:
            pass

        rivals.append({
            "playerId": int(pid),
            "leaderKey": lk,
            "leaderName": _safe_collect("diplo.leaderName", lambda o=other: _description(gc.getLeaderHeadInfo(o.getLeaderType())), u""),
            "civKey": _safe_collect("diplo.civKey", lambda o=other: _civ_key_of_player(o), u""),
            "score": _safe_collect("diplo.score", lambda o=other: int(gc.getGame().getPlayerScore(o.getID())), 0),
            "scoreRank": score_rank_map.get(int(pid)),
            "attitude": attitude,
            "isAtWar": is_at_war,
            "isPlottingWar": False,
            "worstEnemyLeaderKey": None,
            "vassalOfPlayerId": vassal_of,
            "isNeighbor": is_neighbor,
            "_other": other,
        })

    # Resolve worstEnemyLeaderKey per rival.
    for r in rivals:
        we_key = None
        try:
            # find the matching other
            for pid2, other2 in met_list:
                if int(pid2) != r["playerId"]:
                    continue
                we_name = other2.getWorstEnemyName()
                # match by leader name
                for r2 in rivals:
                    if r2["leaderName"] == we_name:
                        we_key = r2["leaderKey"]
                        break
                break
        except:
            we_key = None
        r["worstEnemyLeaderKey"] = we_key
        if "_other" in r:
            del r["_other"]

    # Detect worst-enemy changes and buffer chronicle events.
    global _PREV_WORST_ENEMY
    for r in rivals:
        pid = r.get("playerId")
        we = r.get("worstEnemyLeaderKey")
        prev = _PREV_WORST_ENEMY.get(pid)
        if prev is not None and prev != we and we is not None:
            we_name = None
            for r2 in rivals:
                if r2.get("leaderKey") == we:
                    we_name = r2.get("leaderName")
                    break
            enemy_name = r.get("leaderName")
            headline = u"%s's worst enemy is %s" % (enemy_name or u"?", we_name or u"?")
            _CHRONICLE_BUFFER.append({"type": "worstEnemy", "headline": headline, "isPlayerInvolved": False})
        _PREV_WORST_ENEMY[pid] = we

    def _priority(r):
        return (
            _prio(r.get("isAtWar")),
            _prio(r.get("isPlottingWar")),
            _prio(r.get("isNeighbor")),
            -(r.get("score") or 0),
        )
    rivals.sort(key=_priority)
    return {"rivals": rivals, "rankedCount": ranked_count}


def _see_demographics_mission(gc):
    try:
        for mi in range(int(gc.getNumEspionageMissionInfos())):
            info = gc.getEspionageMissionInfo(mi)
            if info is not None and info.isSeeDemographics():
                return mi
    except:
        pass
    return -1


def _can_see_demo(gc, player, target, mission):
    if mission < 0:
        return True
    try:
        return bool(player.canDoEspionageMission(mission, target.getID(), None, -1))
    except:
        return True


def _collect_demographics():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}
    team = None
    try:
        team = gc.getTeam(player.getTeam())
    except:
        team = None

    met_players = []
    try:
        for pid, other in _met_player_ids(gc, game, player):
            met_players.append(other)
    except:
        met_players = []

    see_mission = _see_demographics_mission(gc)

    my_gnp = 0
    my_mfg = 0
    my_crop = 0
    try:
        my_gnp = int(player.getCommerceRate(CommerceTypes.COMMERCE_GOLD)) + int(player.getCommerceRate(CommerceTypes.COMMERCE_RESEARCH)) + int(player.getCommerceRate(CommerceTypes.COMMERCE_CULTURE)) + int(player.getCommerceRate(CommerceTypes.COMMERCE_ESPIONAGE))
    except:
        my_gnp = 0
    try:
        for c in _iter_cities(player):
            my_mfg += int(c.getYieldRate(YieldTypes.YIELD_PRODUCTION))
            my_crop += int(c.getYieldRate(YieldTypes.YIELD_FOOD))
    except:
        pass
    my_soldiers = 0
    try:
        my_soldiers = int(player.getPower())
    except:
        try:
            if team is not None:
                my_soldiers = int(team.getPower(False))
        except:
            my_soldiers = 0
    my_land = 0
    try:
        my_land = int(player.getTotalLand())
    except:
        my_land = 0

    rival_gnps = []
    rival_mfgs = []
    rival_crops = []
    rival_soldiers = []
    rival_lands = []
    for other in met_players:
        if other is None:
            continue
        if not _can_see_demo(gc, player, other, see_mission):
            continue
        try:
            rg = int(other.getCommerceRate(CommerceTypes.COMMERCE_GOLD)) + int(other.getCommerceRate(CommerceTypes.COMMERCE_RESEARCH)) + int(other.getCommerceRate(CommerceTypes.COMMERCE_CULTURE)) + int(other.getCommerceRate(CommerceTypes.COMMERCE_ESPIONAGE))
            rival_gnps.append(rg)
        except:
            pass
        rm = 0
        rc = 0
        try:
            for c in _iter_cities(other):
                rm += int(c.getYieldRate(YieldTypes.YIELD_PRODUCTION))
                rc += int(c.getYieldRate(YieldTypes.YIELD_FOOD))
        except:
            pass
        rival_mfgs.append(rm)
        rival_crops.append(rc)
        try:
            rival_soldiers.append(int(other.getPower()))
        except:
            pass
        try:
            rival_lands.append(int(other.getTotalLand()))
        except:
            pass

    def _rank_and_best(my_val, rival_vals):
        all_vals = list(rival_vals) + [my_val]
        all_vals.sort(reverse=True)
        rank = 1
        for v in all_vals:
            if v > my_val:
                rank += 1
            else:
                break
        if rival_vals:
            rival_best = max(rival_vals)
        else:
            rival_best = None
        rival_avg = None
        if rival_vals:
            try:
                rival_avg = int(sum(rival_vals) / len(rival_vals))
            except:
                rival_avg = None
        return rank, rival_best, rival_avg

    metrics = []
    labels = [
        ("GNP", my_gnp, rival_gnps),
        ("Mfg", my_mfg, rival_mfgs),
        ("Crop", my_crop, rival_crops),
        ("Soldiers", my_soldiers, rival_soldiers),
        ("Land", my_land, rival_lands),
    ]
    for name, my_val, rival_vals in labels:
        rank, best, avg = _rank_and_best(my_val, rival_vals)
        metrics.append({
            "name": name,
            "rank": rank,
            "myValue": my_val,
            "rivalBest": best,
            "rivalAvg": avg,
        })

    power_series_point = {
        "score": _safe_collect("demo.score", lambda: int(gc.getGame().getPlayerScore(player.getID())), 0),
        "gnp": my_gnp,
        "power": my_soldiers,
        "rivalScore": None,
        "rivalGnp": _max_or_none(rival_gnps),
        "rivalPower": _max_or_none(rival_soldiers),
    }
    seen_scores = []
    for other in met_players:
        if not _can_see_demo(gc, player, other, see_mission):
            continue
        try:
            seen_scores.append(int(gc.getGame().getPlayerScore(other.getID())))
        except:
            continue
    if seen_scores:
        power_series_point["rivalScore"] = max(seen_scores)

    return {
        "metrics": metrics,
        "powerSeriesPoint": power_series_point,
    }




def _pop_of(city):
    try:
        return int(city.getPopulation())
    except:
        return 0

def _collect_cities():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}
    total = 0
    try:
        total = int(player.getNumCities())
    except:
        total = 0

    is_pre_settlement = (total == 0)

    cities_list = []
    try:
        for c in _iter_cities(player):
            cities_list.append(c)
    except:
        pass

    capital = None
    for c in cities_list:
        try:
            if c.isCapital():
                capital = c
                break
        except:
            continue
    if capital is None and cities_list:
        capital = cities_list[0]

    def _hammers(c):
        try:
            return int(c.getYieldRate(YieldTypes.YIELD_PRODUCTION))
        except:
            return 0
    def _commerce(c):
        try:
            return int(c.getCommerceRate(CommerceTypes.COMMERCE_RESEARCH)) + int(c.getCommerceRate(CommerceTypes.COMMERCE_GOLD)) + int(c.getCommerceRate(CommerceTypes.COMMERCE_CULTURE)) + int(c.getCommerceRate(CommerceTypes.COMMERCE_ESPIONAGE))
        except:
            return 0
    def _gp_rate(c):
        try:
            return int(c.getGreatPeopleRate())
        except:
            return 0

    picks = []
    if capital is not None:
        picks.append(capital)
    for ranker in (_hammers, _commerce, _gp_rate):
        if len(picks) >= 4 or not cities_list:
            break
        try:
            cand = sorted(cities_list, key=ranker, reverse=True)[0]
        except:
            cand = None
        if cand is not None and cand not in picks:
            picks.append(cand)
    if len(picks) < 4 and cities_list:
        by_pop = sorted(cities_list, key=_pop_of, reverse=True)
        for c in by_pop:
            if len(picks) >= 4:
                break
            if c not in picks:
                picks.append(c)
    picks = picks[:4]

    featured = []
    for c in picks:
        if c is None:
            continue
        name = u""
        try:
            name = c.getName()
        except:
            try:
                name = c.getNameKey()
            except:
                name = u""

        role_tag = u"city"
        try:
            if capital is not None and c.getID() == capital.getID():
                role_tag = u"capital"
            elif cities_list and cities_list and c is sorted(cities_list, key=_hammers, reverse=True)[0]:
                role_tag = u"production"
            elif cities_list and c is sorted(cities_list, key=_commerce, reverse=True)[0]:
                role_tag = u"science"
            elif cities_list and c is sorted(cities_list, key=_gp_rate, reverse=True)[0] and _gp_rate(c) > 0:
                role_tag = u"greatperson"
        except:
            role_tag = u"city"

        pop = 0
        try:
            pop = int(c.getPopulation())
        except:
            pop = 0

        build_key = u""
        build_name = u""
        build_pct = 0
        build_turns = None
        try:
            bu = int(c.getProductionUnit())
            if bu >= 0:
                info = gc.getUnitInfo(bu)
                build_key = _slug(_type_of(info))
                build_name = _description(info)
            else:
                bb = int(c.getProductionBuilding())
                if bb >= 0:
                    info = gc.getBuildingInfo(bb)
                    build_key = _slug(_type_of(info))
                    build_name = _description(info)
                else:
                    bp = int(c.getProductionProject())
                    if bp >= 0:
                        info = gc.getProjectInfo(bp)
                        build_key = _slug(_type_of(info))
                        build_name = _description(info)
                    else:
                        bproc = int(c.getProductionProcess())
                        if bproc >= 0:
                            info = gc.getProcessInfo(bproc)
                            build_key = _slug(_type_of(info))
                            build_name = _description(info)
        except:
            pass
        try:
            needed = int(c.getProductionNeeded())
            done = int(c.getProduction())
            if needed > 0:
                build_pct = int((done * 100) / needed)
        except:
            build_pct = 0
        try:
            bt = int(c.getProductionTurnsLeft())
            if bt < 0 or bt > 1000:
                bt = None
            build_turns = bt
        except:
            build_turns = None

        food_net = 0
        hammers_net = 0
        commerce_net = 0
        try:
            food_net = int(c.getYieldRate(YieldTypes.YIELD_FOOD))
            hammers_net = int(c.getYieldRate(YieldTypes.YIELD_PRODUCTION))
            commerce_net = int(c.getYieldRate(YieldTypes.YIELD_COMMERCE))
        except:
            pass

        happy_delta = 0
        health_delta = 0
        try:
            happy_delta = int(c.happyLevel() - c.unhappyLevel(0))
        except:
            happy_delta = 0
        try:
            health_delta = int(c.goodHealth() - c.badHealth(False))
        except:
            health_delta = 0

        whip_anger = 0
        try:
            whip_anger = int(c.getHurryAngerTimer())
        except:
            whip_anger = 0

        featured.append({
            "name": name,
            "roleTag": role_tag,
            "population": pop,
            "buildKey": build_key,
            "buildName": build_name,
            "buildProgressPct": build_pct,
            "buildTurnsLeft": build_turns,
            "foodNet": food_net,
            "hammersNet": hammers_net,
            "commerceNet": commerce_net,
            "happyDelta": happy_delta,
            "healthDelta": health_delta,
            "whipAngerTurns": whip_anger,
        })

    return {
        "totalCityCount": total,
        "isPreSettlement": is_pre_settlement,
        "featured": featured,
    }


def _collect_gp_and_wonders():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}
    gp_candidates = []
    try:
        for c in _iter_cities(player):
            rate = 0
            try:
                rate = int(c.getGreatPeopleRate())
            except:
                rate = 0
            if rate <= 0:
                continue
            progress = 0
            try:
                progress = int(c.getGreatPeopleProgress())
            except:
                progress = 0
            threshold = 0
            try:
                threshold = int(player.greatPeopleThreshold(False))
            except:
                threshold = 0
            turns_left = None
            if threshold > progress and rate > 0:
                try:
                    turns_left = int((threshold - progress + rate - 1) / rate)
                except:
                    turns_left = None

            odds = []
            total_rate = 0
            gp_unit_types = []
            try:
                for ui in range(int(gc.getNumUnitInfos())):
                    try:
                        r = int(c.getGreatPeopleUnitRate(ui))
                        if r > 0:
                            gp_unit_types.append(ui)
                            total_rate += r
                    except:
                        continue
            except:
                pass
            for ui in gp_unit_types:
                try:
                    r = int(c.getGreatPeopleUnitRate(ui))
                    if total_rate > 0:
                        pct = int((r * 100) / total_rate)
                    else:
                        pct = 0
                    info = gc.getUnitInfo(ui)
                    odds.append({
                        "unitKey": _slug(_type_of(info)),
                        "unitName": _description(info),
                        "pct": pct,
                    })
                except:
                    continue
            # Adjust rounding so odds sum to 100.
            try:
                total_pct = 0
                for o in odds:
                    total_pct += int(o.get("pct", 0))
                if odds and total_pct != 100:
                    diff = 100 - total_pct
                    # add diff to the largest entry
                    largest = 0
                    largest_idx = 0
                    for oi in range(len(odds)):
                        if int(odds[oi].get("pct", 0)) >= largest:
                            largest = int(odds[oi].get("pct", 0))
                            largest_idx = oi
                    odds[largest_idx]["pct"] = int(odds[largest_idx].get("pct", 0)) + diff
            except:
                pass
            name = u""
            try:
                name = c.getName()
            except:
                name = u""
            gp_candidates.append({
                "cityName": name,
                "turnsLeft": turns_left,
                "odds": odds,
                "_rate": rate,
            })
    except:
        pass
    # sort by rate desc, take top 2
    gp_candidates.sort(key=lambda g: g.get("_rate", 0), reverse=True)
    for g in gp_candidates:
        if "_rate" in g:
            del g["_rate"]
    gp_candidates = gp_candidates[:2]

    wonders_in_progress = []
    try:
        for c in _iter_cities(player):
            try:
                bb = int(c.getProductionBuilding())
            except:
                bb = -1
            if bb < 0:
                continue
            try:
                binfo = gc.getBuildingInfo(bb)
            except:
                continue
            is_wonder = False
            try:
                bclass = gc.getBuildingClassInfo(binfo.getBuildingClassType())
                if int(bclass.getMaxGlobalInstances()) == 1:
                    is_wonder = True
            except:
                is_wonder = False
            if not is_wonder:
                continue
            name = u""
            try:
                name = c.getName()
            except:
                name = u""
            wonders_in_progress.append({
                "cityName": name,
                "wonderKey": _slug(_type_of(binfo)),
                "wonderName": _description(binfo),
                "turnsLeft": _safe_collect("wip.turns", lambda cc=c: int(cc.getProductionTurnsLeft()), None),
            })
    except:
        pass

    owned_wonders = []
    try:
        num_buildings = int(gc.getNumBuildingInfos())
    except:
        num_buildings = 0
    for bi in range(num_buildings):
        try:
            binfo = gc.getBuildingInfo(bi)
            bclass = gc.getBuildingClassInfo(binfo.getBuildingClassType())
            if int(bclass.getMaxGlobalInstances()) != 1:
                continue
            has = False
            try:
                bclass = int(binfo.getBuildingClassType())
                if int(player.getBuildingClassCount(bclass)) > 0:
                    has = True
            except:
                try:
                    for c in _iter_cities(player):
                        if int(c.getNumBuilding(bi)) > 0:
                            has = True
                            break
                except:
                    has = False
            if has:
                owned_wonders.append(_slug(_type_of(binfo)))
        except:
            continue

    return {
        "gpCandidates": gp_candidates,
        "wondersInProgress": wonders_in_progress,
        "ownedWonders": owned_wonders,
    }


def _collect_military():
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return {}
    team = None
    try:
        team = gc.getTeam(player.getTeam())
    except:
        team = None

    is_at_war = False
    try:
        for pid, other in _met_player_ids(gc, game, player):
            if other is None:
                continue
            try:
                if gc.getTeam(player.getTeam()).isAtWar(other.getTeam()):
                    is_at_war = True
                    break
            except:
                continue
    except:
        is_at_war = False

    unit_upkeep = 0
    try:
        unit_upkeep = int(player.getGoldPerUnit())
    except:
        unit_upkeep = 0

    gg_xp = 0
    gg_target = 0
    try:
        gg_xp = int(player.getCombatExperience())
    except:
        gg_xp = 0
    try:
        gg_target = int(player.greatPeopleThreshold(True))
    except:
        gg_target = 0

    war_weariness = 0
    try:
        war_weariness = int(player.getWarWearinessPercentAnger())
    except:
        war_weariness = 0

    unit_counts = {}
    try:
        (u, it) = player.firstUnit(False)
        while u is not None:
            try:
                ut = int(u.getUnitType())
                info = gc.getUnitInfo(ut)
                key = _slug(_type_of(info))
                if key:
                    unit_counts[key] = unit_counts.get(key, 0) + 1
            except:
                pass
            (u, it) = player.nextUnit(it, False)
    except:
        pass
    top_units = []
    for key, count in sorted(unit_counts.items(), key=lambda kv: kv[1], reverse=True)[:6]:
        top_units.append({"unitKey": key, "count": count})

    power_ratios = []
    try:
        my_power = int(player.getPower())
    except:
        my_power = 0
    met = _met_player_ids(gc, game, player)
    see_mission = _see_demographics_mission(gc)
    for pid, other in met[:4]:
        if other is None:
            continue
        ratio = None
        try:
            their_power = int(other.getPower())
            if their_power > 0:
                ratio = float(my_power) / float(their_power)
        except:
            ratio = None
        see_demo = _can_see_demo(gc, player, other, see_mission)
        if not see_demo:
            ratio = None
        power_ratios.append({
            "playerId": int(pid),
            "leaderKey": _leader_key(other),
            "ratio": ratio,
            "hasIntel": see_demo,
        })

    return {
        "isAtWar": is_at_war,
        "unitUpkeepGold": unit_upkeep,
        "greatGeneralXpCurrent": gg_xp,
        "greatGeneralXpTarget": gg_target,
        "warWearinessLevel": war_weariness,
        "topUnits": top_units,
        "powerRatios": power_ratios,
    }

# ---------------------------------------------------------------------------
# Snapshot assembly and disk output
# ---------------------------------------------------------------------------
def build_snapshot():
    meta = _safe_collect("meta", _collect_meta, {"schemaVersion": SCHEMA_VERSION})
    identity = _safe_collect("identity", _collect_identity, {})
    civics = _safe_collect("civics", _collect_civics, {})
    religion = _safe_collect("religion", _collect_religion, {})
    economy = _safe_collect("economy", _collect_economy, {})
    tech = _safe_collect("tech", _collect_tech, {})
    diplomacy = _safe_collect("diplomacy", _collect_diplomacy, {})
    demographics = _safe_collect("demographics", _collect_demographics, {})
    cities = _safe_collect("cities", _collect_cities, {})
    gp_wonders = _safe_collect("greatPeopleAndWonders", _collect_gp_and_wonders, {})
    military = _safe_collect("military", _collect_military, {})
    # Ensure economy has goldenAge even if _collect_economy failed.
    if not isinstance(economy, dict):
        economy = {}
    if "goldenAge" not in economy:
        economy["goldenAge"] = _collect_golden_age()
    return {
        "meta": meta,
        "identity": identity,
        "civics": civics,
        "religion": religion,
        "economy": economy,
        "tech": tech,
        "diplomacy": diplomacy,
        "demographics": demographics,
        "cities": cities,
        "greatPeopleAndWonders": gp_wonders,
        "military": military,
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
# Phase 4: buffered event hooks -> events.json (flushed once per turn)
# ---------------------------------------------------------------------------
_CHRONICLE_BUFFER = []
_COMBAT_DELTA_BUFFER = []


def _active_player_id():
    try:
        return int(_context().getGame().getActivePlayer())
    except:
        return -1


def _flush_events(turn_offset=0):
    """Write the buffered events to events.json and clear the buffers.

    turn_offset=1 is used by EndPlayerTurn: the engine fires it AFTER the
    player's cities are processed (growth, builds, borders), and the player
    reads that news in the game's log at the start of the NEXT turn, so the
    batch is stamped with that turn."""
    if not ENABLED or not LIVE_DATA_DIR:
        _CHRONICLE_BUFFER[:] = []
        _COMBAT_DELTA_BUFFER[:] = []
        return False
    try:
        # Random events (Event Log stories) come from the C++ DLL and never
        # pass through Python's addMessage, so read them from the player's
        # "events occurred" records instead. Prepend so they lead the batch.
        batch_turn = _safe_collect("meta.turn", lambda: _collect_turn(_context().getGame()) + turn_offset, 0)
        random_events = _safe_collect("randomEvents", lambda: _collect_random_events(batch_turn), [])
        world_news = _safe_collect("worldNews", lambda: _collect_world_news(batch_turn), [])
        if world_news:
            random_events = random_events + world_news
        if random_events:
            _CHRONICLE_BUFFER[0:0] = random_events
    except:
        pass
    try:
        payload = {
            "meta": {
                "campaignId": _collect_campaign_id(),
                "turn": _safe_collect("meta.turn", lambda: _collect_turn(_context().getGame()) + turn_offset, 0),
            },
            "chronicleEvents": list(_CHRONICLE_BUFFER),
            "combatDeltas": list(_COMBAT_DELTA_BUFFER),
        }
        ok = _atomic_write(os.path.join(LIVE_DATA_DIR, EVENTS_FILENAME), _dumps(payload))
    except:
        _log("flushEvents failed: %s" % _exc_text())
        ok = False
    _CHRONICLE_BUFFER[:] = []
    _COMBAT_DELTA_BUFFER[:] = []
    return ok


# ---------------------------------------------------------------------------
# Random events (the long "story" entries in the in-game Event Log)
# ---------------------------------------------------------------------------
_RANDOM_EVENT_API_LOGGED = []


def _key_or_blank(function):
    try:
        value = function()
        if value is None:
            return u""
        return _to_unicode(value)
    except:
        return u""


def _trigger_text_key_from_table(trigger, era):
    table = None
    try:
        import Civ4InfoBarEventTexts
        table = Civ4InfoBarEventTexts.TRIGGER_TEXTS
    except:
        table = None
    if table is None:
        if not _RANDOM_EVENT_API_LOGGED:
            _RANDOM_EVENT_API_LOGGED.append(1)
            _log("randomEvents: no getNumTexts and no Civ4InfoBarEventTexts table (re-run deploy.py); using event descriptions")
        return None
    try:
        entries = table.get(str(trigger.getType()), ())
    except:
        entries = ()
    era_type = u"NONE"
    try:
        if era >= 0:
            era_type = _to_unicode(_context().getEraInfo(era).getType())
    except:
        era_type = u"NONE"
    fallback = None
    for entry in entries:
        key = entry[0]
        text_era = entry[1]
        if text_era == "NONE" or text_era == era_type:
            return key
        if fallback is None:
            fallback = key
    return fallback


def _trigger_text_key(trigger, era):
    """First trigger text valid for the player's era (the engine picks one of
    these at random; we can't see which, so take the first deterministic one).
    Returns None when no text can be found."""
    try:
        count = int(trigger.getNumTexts())
    except:
        # The AND2 DLL doesn't expose getNumTexts/getText: use the table that
        # deploy.py extracted from CIV4EventTriggerInfos.xml.
        return _trigger_text_key_from_table(trigger, era)
    fallback = None
    for i in range(count):
        try:
            key = trigger.getText(i)
        except:
            continue
        if not key:
            continue
        text_era = -1
        try:
            text_era = int(trigger.getTextEra(i))
        except:
            text_era = -1
        if text_era == -1 or text_era == era:
            return key
        if fallback is None:
            fallback = key
    return fallback


def _random_event_headline(gc, player, data, event_info):
    trigger = None
    try:
        trigger = gc.getEventTriggerInfo(int(data.eTrigger))
    except:
        trigger = None
    era = -1
    try:
        era = int(player.getCurrentEra())
    except:
        era = -1
    key = None
    if trigger is not None:
        key = _trigger_text_key(trigger, era)
    if key:
        # Argument order mirrors CvPlayer::initTriggeredData in the SDK:
        # %s1 other civ adj, %s2 city, %s3 unit, %s4 religion adj,
        # %s5 building, %s6 other player's city, %s7 terrain, %s8 improvement,
        # %s9 bonus, %s10 route, %s11 corporation.
        city = None
        try:
            if int(data.iCityId) >= 0:
                city = player.getCity(int(data.iCityId))
        except:
            city = None
        plot = None
        try:
            if int(data.iPlotX) >= 0 and int(data.iPlotY) >= 0:
                plot = CyMap().plot(int(data.iPlotX), int(data.iPlotY))
        except:
            plot = None
        other = None
        try:
            if int(data.eOtherPlayer) >= 0:
                other = gc.getPlayer(int(data.eOtherPlayer))
        except:
            other = None
        args = (
            _key_or_blank(lambda: other.getCivilizationAdjectiveKey()),
            _key_or_blank(lambda: city.getNameKey()),
            _key_or_blank(lambda: player.getUnit(int(data.iUnitId)).getNameKey()),
            _key_or_blank(lambda: gc.getReligionInfo(int(data.eReligion)).getAdjectiveKey()),
            _key_or_blank(lambda: gc.getBuildingInfo(int(data.eBuilding)).getTextKey()),
            _key_or_blank(lambda: other.getCity(int(data.iOtherPlayerCityId)).getNameKey()),
            _key_or_blank(lambda: gc.getTerrainInfo(int(plot.getTerrainType())).getTextKey()),
            _key_or_blank(lambda: gc.getImprovementInfo(int(plot.getImprovementType())).getTextKey()),
            _key_or_blank(lambda: gc.getBonusInfo(int(plot.getBonusType())).getTextKey()),
            _key_or_blank(lambda: gc.getRouteInfo(int(plot.getRouteType())).getTextKey()),
            _key_or_blank(lambda: gc.getCorporationInfo(int(data.eCorporation)).getTextKey()),
        )
        try:
            text = _to_unicode(CyTranslator().getText(key, args))
            if text and text.strip() and not text.startswith(u"TXT_KEY"):
                return text
        except:
            pass
    # Fallback: the event's own description.
    try:
        text = _description(event_info)
        if text:
            return text
    except:
        pass
    return u""


def _collect_random_events(batch_turn=None):
    """Random events that fired for the active player this turn or last.

    Stateless: every flush re-reads the engine's own records and reports
    anything recent; the companion server dedupes repeated headlines.

    Each event carries its own display turn so re-reports on later flushes
    never look like new news: events fire in CvPlayer::doTurn at the end of
    display turn D (raw iTurn = D - 1) and the player reads them on D + 1,
    i.e. iTurn + 2, capped at the turn of the batch being written."""
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return []
    active_id = int(game.getActivePlayer())
    turn = int(game.getGameTurn())
    result = []
    seen = []
    count = int(gc.getNumEventInfos())
    for e in range(count):
        try:
            data = player.getEventOccured(e)
        except:
            continue
        if data is None:
            continue
        try:
            if int(data.iTurn) < turn - 1:
                continue
            if int(data.ePlayer) != active_id:
                continue
        except:
            continue
        try:
            trigger_id = int(data.iId)
        except:
            trigger_id = -1
        # Several events (choices) can share one trigger: report it once.
        if trigger_id >= 0 and trigger_id in seen:
            continue
        seen.append(trigger_id)
        headline = _random_event_headline(gc, player, data, gc.getEventInfo(e))
        if headline:
            news_turn = int(data.iTurn) + 2
            if batch_turn is not None and batch_turn > 0 and news_turn > batch_turn:
                news_turn = batch_turn
            result.append({
                "type": "randomEvent",
                "headline": headline,
                "isPlayerInvolved": True,
                "turn": news_turn,
            })
    return result


# ---------------------------------------------------------------------------
# World news: other civs' random events ("A slave revolt has taken place in
# the Persian city of Susa"). The engine sends these from C++ to every player
# who has met that civ, so read the same engine records for met civs instead.
# ---------------------------------------------------------------------------
_WORLD_NEWS_EVENTS = []      # static: event indices whose trigger has world news
_WORLD_NEWS_LOADED = []


def _event_tables():
    try:
        import Civ4InfoBarEventTexts
        return Civ4InfoBarEventTexts
    except:
        return None


def _world_news_event_indices(gc):
    if _WORLD_NEWS_LOADED:
        return _WORLD_NEWS_EVENTS
    _WORLD_NEWS_LOADED.append(1)
    tables = _event_tables()
    if tables is None:
        _log("worldNews: no Civ4InfoBarEventTexts table (re-run deploy.py)")
        return _WORLD_NEWS_EVENTS
    try:
        trigger_events = tables.TRIGGER_EVENTS
    except:
        return _WORLD_NEWS_EVENTS
    for trigger_type in trigger_events.keys():
        for event_type in trigger_events[trigger_type]:
            try:
                index = int(gc.getInfoTypeForString(event_type))
            except:
                index = -1
            if index >= 0 and index not in _WORLD_NEWS_EVENTS:
                _WORLD_NEWS_EVENTS.append(index)
    return _WORLD_NEWS_EVENTS


def _world_news_headline(gc, owner, data):
    tables = _event_tables()
    if tables is None:
        return u""
    try:
        trigger_type = str(gc.getEventTriggerInfo(int(data.eTrigger)).getType())
        keys = tables.WORLD_NEWS.get(trigger_type, ())
    except:
        keys = ()
    if not keys:
        return u""
    city = None
    try:
        if int(data.iCityId) >= 0:
            city = owner.getCity(int(data.iCityId))
    except:
        city = None
    other = None
    try:
        if int(data.eOtherPlayer) >= 0:
            other = gc.getPlayer(int(data.eOtherPlayer))
    except:
        other = None
    # Argument order mirrors the engine's world-news text: %s1 civ adjective,
    # %s2 city, %s3 religion adjective, %s4 other civ adjective,
    # %s5 other civ's city, %s6 corporation.
    args = (
        _key_or_blank(lambda: owner.getCivilizationAdjectiveKey()),
        _key_or_blank(lambda: city.getNameKey()),
        _key_or_blank(lambda: gc.getReligionInfo(int(data.eReligion)).getAdjectiveKey()),
        _key_or_blank(lambda: other.getCivilizationAdjectiveKey()),
        _key_or_blank(lambda: other.getCity(int(data.iOtherPlayerCityId)).getNameKey()),
        _key_or_blank(lambda: gc.getCorporationInfo(int(data.eCorporation)).getTextKey()),
    )
    try:
        text = _to_unicode(CyTranslator().getText(keys[0], args))
        if text and text.strip() and not text.startswith(u"TXT_KEY"):
            return text
    except:
        pass
    return u""


def _collect_world_news(batch_turn=None):
    """World news for events of civs the active player has met.

    Same visibility rule as the engine: we must have met the civ the event
    happened to, and the other civ involved (if any)."""
    gc = _context()
    game = gc.getGame()
    player = _active_player(gc, game)
    if player is None:
        return []
    events = _world_news_event_indices(gc)
    if not events:
        return []
    turn = int(game.getGameTurn())
    try:
        my_team = gc.getTeam(int(player.getTeam()))
    except:
        return []
    result = []
    seen = []
    for pair in _met_player_ids(gc, game, player):
        pid = pair[0]
        owner = pair[1]
        for e in events:
            try:
                data = owner.getEventOccured(e)
            except:
                continue
            if data is None:
                continue
            try:
                if int(data.iTurn) < turn - 1 or int(data.ePlayer) != pid:
                    continue
                other_id = int(data.eOtherPlayer)
            except:
                continue
            if other_id >= 0:
                try:
                    if not my_team.isHasMet(gc.getPlayer(other_id).getTeam()):
                        continue
                except:
                    continue
            ident = (pid, int(data.iId))
            if ident in seen:
                continue
            seen.append(ident)
            headline = _world_news_headline(gc, owner, data)
            if not headline:
                continue
            news_turn = int(data.iTurn) + 2
            if batch_turn is not None and batch_turn > 0 and news_turn > batch_turn:
                news_turn = batch_turn
            result.append({
                "type": "randomEvent",
                "headline": headline,
                "isPlayerInvolved": False,
                "turn": news_turn,
            })
    return result


def _collect_campaign_id():
    # Reuse meta collector's campaignId if available.
    try:
        m = _collect_meta()
        if isinstance(m, dict) and "campaignId" in m:
            return m["campaignId"]
    except:
        pass
    return u""


def _is_barbarian_or_animal_unit(unit):
    try:
        if unit is None:
            return True
        if unit.isBarbarian():
            return True
    except:
        pass
    try:
        info = _context().getUnitInfo(unit.getUnitType())
        if info is not None and info.isAnimal():
            return True
    except:
        pass
    return False


def _on_combat_result(argsList):
    try:
        if len(argsList) < 2:
            return
        pWinner, pLoser = argsList[0], argsList[1]
        if pWinner is None or pLoser is None:
            return
        if _is_barbarian_or_animal_unit(pWinner) or _is_barbarian_or_animal_unit(pLoser):
            return
        active_id = _active_player_id()
        winner_owner = -1
        loser_owner = -1
        try:
            winner_owner = int(pWinner.getOwner())
        except:
            pass
        try:
            loser_owner = int(pLoser.getOwner())
        except:
            pass
        # Only record if the active player is involved.
        if active_id < 0 or (winner_owner != active_id and loser_owner != active_id):
            return
        try:
            loser_info = _context().getUnitInfo(pLoser.getUnitType())
            unit_key = _slug(_type_of(loser_info))
            hammer_cost = 0
            try:
                hammer_cost = int(loser_info.getProductionCost())
            except:
                hammer_cost = 0
        except:
            unit_key = u""
            hammer_cost = 0
        if loser_owner == active_id:
            enemy_id = winner_owner
        else:
            enemy_id = loser_owner
        if loser_owner == active_id:
            result = "LOST"
        else:
            result = "KILLED"
        _COMBAT_DELTA_BUFFER.append({
            "enemyPlayerId": enemy_id,
            "result": result,
            "unitKey": unit_key,
            "hammerCost": hammer_cost,
        })
    except:
        _log("combatResult hook failed: %s" % _exc_text())


def _on_building_built(argsList):
    try:
        if len(argsList) < 2:
            return
        pCity, iBuildingType = argsList[0], argsList[1]
        if pCity is None:
            return
        owner = -1
        try:
            owner = int(pCity.plot().getOwner())
        except:
            try:
                owner = int(pCity.getOwner())
            except:
                owner = -1
        active_id = _active_player_id()
        if active_id < 0 or owner != active_id:
            return
        try:
            info = _context().getBuildingInfo(int(iBuildingType))
            name = _description(info)
            key = _slug(_type_of(info))
        except:
            name = u""
            key = u""
        city_name = u""
        try:
            city_name = pCity.getName()
        except:
            city_name = u""
        headline = u"Built %s in %s" % (name, city_name)
        _CHRONICLE_BUFFER.append({
            "type": "buildingBuilt",
            "headline": headline,
            "isPlayerInvolved": True,
        })
    except:
        _log("buildingBuilt hook failed: %s" % _exc_text())


def _on_tech_acquired(argsList):
    try:
        if len(argsList) < 4:
            return
        iTechType, iTeam, iPlayer, bAnnounce = argsList[0], argsList[1], argsList[2], argsList[3]
        active_id = _active_player_id()
        if iPlayer is None or int(iPlayer) < 0:
            return
        if active_id < 0 or int(iPlayer) != active_id:
            return
        global _RECENT_TECHS
        try:
            ti = int(iTechType)
            if ti >= 0 and ti not in _RECENT_TECHS:
                _RECENT_TECHS.insert(0, ti)
            while len(_RECENT_TECHS) > 3:
                _RECENT_TECHS.pop()
            _save_recent_techs()
        except:
            pass
        try:
            info = _context().getTechInfo(int(iTechType))
            name = _description(info)
        except:
            name = u""
        _tech_key = u""
        try:
            _tech_key = _slug(_type_of(_context().getTechInfo(int(iTechType))))
        except:
            _tech_key = u""
        _CHRONICLE_BUFFER.append({
            "type": "techAcquired",
            "techKey": _tech_key,
            "headline": u"Researched %s" % (name,),
            "isPlayerInvolved": True,
        })
    except:
        _log("techAcquired hook failed: %s" % _exc_text())


def _on_change_war(argsList):
    try:
        if len(argsList) < 3:
            return
        bIsWar, iTeam, iRivalTeam = argsList[0], argsList[1], argsList[2]
        active_id = _active_player_id()
        active_team = -1
        try:
            if active_id >= 0:
                active_team = int(_context().getPlayer(active_id).getTeam())
        except:
            active_team = -1
        if active_team < 0 or (int(iTeam) != active_team and int(iRivalTeam) != active_team):
            return
        # resolve rival leader name
        rival_name = u"rival"
        try:
            for pid, other in _met_player_ids(_context(), _context().getGame(), _active_player(_context(), _context().getGame())):
                if int(other.getTeam()) == int(iRivalTeam) or int(other.getTeam()) == int(iTeam):
                    if int(other.getTeam()) != active_team:
                        if hasattr(other, "getName"):
                            rival_name = other.getName()
                        else:
                            rival_name = _description(_context().getLeaderHeadInfo(other.getLeaderType()))
                        break
        except:
            pass
        if bIsWar:
            headline = u"Declared war on %s" % (rival_name,)
        else:
            headline = u"Made peace with %s" % (rival_name,)
        _CHRONICLE_BUFFER.append({
            "type": "changeWar",
            "headline": headline,
            "isPlayerInvolved": True,
        })
    except:
        _log("changeWar hook failed: %s" % _exc_text())


def _on_great_person_born(argsList):
    try:
        if len(argsList) < 3:
            return
        pUnit, iPlayer, pCity = argsList[0], argsList[1], argsList[2]
        if iPlayer is None or int(iPlayer) < 0:
            return
        active_id = _active_player_id()
        if active_id < 0 or int(iPlayer) != active_id:
            return
        gp_name = u"Great Person"
        try:
            gp_name = _description(_context().getUnitInfo(pUnit.getUnitType()))
        except:
            pass
        city_name = u""
        try:
            city_name = pCity.getName()
        except:
            pass
        _CHRONICLE_BUFFER.append({
            "type": "greatPersonBorn",
            "headline": u"%s born in %s" % (gp_name, city_name),
            "isPlayerInvolved": True,
        })
    except:
        _log("greatPersonBorn hook failed: %s" % _exc_text())


# ---------------------------------------------------------------------------
# Extra event hooks (turn-start / major game events) -> chronicle buffer
# ---------------------------------------------------------------------------

def _on_city_built(argsList):
    try:
        city = argsList[0]
        name = u""
        try:
            name = _unicode_type(city.getName())
        except:
            name = u""
        owner = -1
        try:
            owner = int(city.getOwner())
        except:
            owner = -1
        active_id = _active_player_id()
        if active_id < 0 or owner != active_id:
            return
        _CHRONICLE_BUFFER.append({"type": "cityBuilt", "headline": u"Founded %s" % (name,), "isPlayerInvolved": True})
    except:
        _log("cityBuilt hook failed: %s" % _exc_text())


def _on_city_acquired(argsList):
    try:
        # BTS signature: (iPreviousOwner, iNewOwner, pCity, bConquest, bTrade)
        if len(argsList) < 3:
            return
        city = argsList[2]
        name = u""
        try:
            name = _unicode_type(city.getName())
        except:
            name = u""
        new_owner = -1
        try:
            new_owner = int(argsList[1])
        except:
            new_owner = -1
        active_id = _active_player_id()
        if active_id < 0 or new_owner != active_id:
            return
        _CHRONICLE_BUFFER.append({"type": "cityAcquired", "headline": u"Acquired %s" % (name,), "isPlayerInvolved": True})
    except:
        _log("cityAcquired hook failed: %s" % _exc_text())


def _on_city_razed(argsList):
    try:
        # BTS signature: (pCity, iPlayer) -- only report razes by the active
        # player (anything else would leak rival activity).
        city = argsList[0]
        razer = -1
        try:
            if len(argsList) > 1:
                razer = int(argsList[1])
        except:
            razer = -1
        active_id = _active_player_id()
        if active_id < 0 or razer != active_id:
            return
        name = u""
        try:
            name = _unicode_type(city.getName())
        except:
            name = u""
        _CHRONICLE_BUFFER.append({"type": "cityRazed", "headline": u"Razed %s" % (name,), "isPlayerInvolved": True})
    except:
        _log("cityRazed hook failed: %s" % _exc_text())


def _on_golden_age(argsList):
    try:
        iPlayer = int(argsList[0])
        active_id = _active_player_id()
        if active_id < 0 or iPlayer != active_id:
            return
        _CHRONICLE_BUFFER.append({"type": "goldenAge", "headline": u"Golden Age begins", "isPlayerInvolved": True})
    except:
        _log("goldenAge hook failed: %s" % _exc_text())


def _on_end_golden_age(argsList):
    try:
        iPlayer = int(argsList[0])
        active_id = _active_player_id()
        if active_id < 0 or iPlayer != active_id:
            return
        _CHRONICLE_BUFFER.append({"type": "goldenAgeEnd", "headline": u"Golden Age ends", "isPlayerInvolved": True})
    except:
        _log("endGoldenAge hook failed: %s" % _exc_text())


def _on_religion_founded(argsList):
    try:
        iReligion, iFounder = argsList[0], argsList[1]
        active_id = _active_player_id()
        if active_id < 0 or int(iFounder) != active_id:
            return
        rname = u""
        try:
            rname = u""
        except:
            rname = u""
        try:
            rname = _unicode_type(_context().getReligionInfo(int(iReligion)).getDescription())
        except:
            rname = u""
        _CHRONICLE_BUFFER.append({"type": "religionFounded", "headline": u"Founded %s" % (rname,), "isPlayerInvolved": True})
    except:
        _log("religionFounded hook failed: %s" % _exc_text())


def _on_religion_spread(argsList):
    try:
        # BTS signature: (iReligion, iOwner, pSpreadCity)
        iReligion = argsList[0]
        city = None
        if len(argsList) > 2:
            city = argsList[2]
        owner = -1
        try:
            if city is not None:
                owner = int(city.getOwner())
            else:
                owner = -1
        except:
            owner = -1
        active_id = _active_player_id()
        if active_id < 0 or owner != active_id:
            return
        rname = u""
        try:
            rname = _unicode_type(_context().getReligionInfo(int(iReligion)).getDescription())
        except:
            rname = u""
        cname = u""
        try:
            if city is not None:
                cname = _unicode_type(city.getName())
            else:
                cname = u""
        except:
            cname = u""
        _CHRONICLE_BUFFER.append({"type": "religionSpread", "headline": u"%s spread to %s" % (rname, cname), "isPlayerInvolved": True})
    except:
        _log("religionSpread hook failed: %s" % _exc_text())


def _on_corporation_founded(argsList):
    try:
        iCorporation, iFounder = argsList[0], argsList[1]
        active_id = _active_player_id()
        if active_id < 0 or int(iFounder) != active_id:
            return
        cname = u""
        try:
            cname = _unicode_type(_context().getCorporationInfo(int(iCorporation)).getDescription())
        except:
            cname = u""
        _CHRONICLE_BUFFER.append({"type": "corporationFounded", "headline": u"Founded %s" % (cname,), "isPlayerInvolved": True})
    except:
        _log("corporationFounded hook failed: %s" % _exc_text())


def _on_unit_promoted(argsList):
    try:
        pUnit = argsList[0]
        if len(argsList) > 1:
            iPromotion = argsList[1]
        else:
            iPromotion = -1
        owner = -1
        try:
            owner = int(pUnit.getOwner())
        except:
            owner = -1
        active_id = _active_player_id()
        if active_id < 0 or owner != active_id:
            return
        uname = u""
        try:
            uname = _description(_context().getUnitInfo(pUnit.getUnitType()))
        except:
            uname = u""
        pname = u""
        try:
            pname = _description(_context().getPromotionInfo(iPromotion))
        except:
            pname = u""
        _CHRONICLE_BUFFER.append({"type": "unitPromoted", "headline": u"%s promoted (%s)" % (uname, pname), "isPlayerInvolved": True})
    except:
        _log("unitPromoted hook failed: %s" % _exc_text())


def _on_unit_upgraded(argsList):
    try:
        pOldUnit = argsList[0]
        if len(argsList) > 1:
            pNewUnit = argsList[1]
        else:
            pNewUnit = None
        owner = -1
        try:
            owner = int(pOldUnit.getOwner())
        except:
            owner = -1
        active_id = _active_player_id()
        if active_id < 0 or owner != active_id:
            return
        oname = u""
        try:
            oname = _description(_context().getUnitInfo(pOldUnit.getUnitType()))
        except:
            oname = u""
        nname = u""
        try:
            if pNewUnit is not None:
                nname = _description(_context().getUnitInfo(pNewUnit.getUnitType()))
            else:
                nname = u""
        except:
            nname = u""
        _CHRONICLE_BUFFER.append({"type": "unitUpgraded", "headline": u"%s upgraded to %s" % (oname, nname), "isPlayerInvolved": True})
    except:
        _log("unitUpgraded hook failed: %s" % _exc_text())


def _on_city_growth(argsList):
    try:
        city = argsList[0]
        if len(argsList) > 1:
            iPlayer = int(argsList[1])
        else:
            iPlayer = -1
        active_id = _active_player_id()
        if active_id < 0 or iPlayer != active_id:
            return
        cname = u""
        try:
            cname = _unicode_type(city.getName())
        except:
            cname = u""
        pop = 0
        try:
            pop = int(city.getPopulation())
        except:
            pop = 0
        _CHRONICLE_BUFFER.append({"type": "cityGrowth", "headline": u"%s has grown to size %d" % (cname, pop), "isPlayerInvolved": True})
    except:
        _log("cityGrowth hook failed: %s" % _exc_text())


def _on_culture_expansion(argsList):
    try:
        city = argsList[0]
        if len(argsList) > 1:
            iPlayer = int(argsList[1])
        else:
            iPlayer = -1
        active_id = _active_player_id()
        if active_id < 0 or iPlayer != active_id:
            return
        cname = u""
        try:
            cname = _unicode_type(city.getName())
        except:
            cname = u""
        _CHRONICLE_BUFFER.append({"type": "cultureExpansion", "headline": u"Borders expanded in %s" % (cname,), "isPlayerInvolved": True})
    except:
        _log("cultureExpansion hook failed: %s" % _exc_text())


def _on_first_contact(argsList):
    try:
        if len(argsList) > 0:
            iTeam = int(argsList[0])
        else:
            iTeam = -1
        if len(argsList) > 1:
            iHasMetTeam = int(argsList[1])
        else:
            iHasMetTeam = -1
        active_id = _active_player_id()
        if active_id < 0:
            return
        try:
            my_team = int(_context().getPlayer(active_id).getTeam())
        except:
            return
        if iTeam != my_team and iHasMetTeam != my_team:
            return
        if iTeam == my_team:
            other_team = iHasMetTeam
        else:
            other_team = iTeam
        if other_team < 0 or other_team == my_team:
            return
        # Resolve leader name of the met team.
        leader_name = u"new civilization"
        try:
            for pid in range(_context().getMAX_PLAYERS()):
                p = _context().getPlayer(pid)
                if p is None:
                    continue
                if int(p.getTeam()) == other_team and p.isAlive():
                    leader_name = _description(_context().getLeaderHeadInfo(p.getLeaderType()))
                    break
        except:
            pass
        _CHRONICLE_BUFFER.append({"type": "firstContact", "headline": u"Met %s" % (leader_name,), "isPlayerInvolved": True})
    except:
        _log("firstContact hook failed: %s" % _exc_text())


def _on_goody_received(argsList):
    try:
        if len(argsList) > 0:
            iPlayer = int(argsList[0])
        else:
            iPlayer = -1
        active_id = _active_player_id()
        if active_id < 0 or iPlayer != active_id:
            return
        _CHRONICLE_BUFFER.append({"type": "goodyReceived", "headline": u"Received a tribal village reward", "isPlayerInvolved": True})
    except:
        _log("goodyReceived hook failed: %s" % _exc_text())


def _on_improvement_built(argsList):
    try:
        if len(argsList) > 0:
            iImprovement = int(argsList[0])
        else:
            iImprovement = -1
        if len(argsList) > 1:
            iX = int(argsList[1])
        else:
            iX = -1
        if len(argsList) > 2:
            iY = int(argsList[2])
        else:
            iY = -1
        # BTS signature is (iImprovement, iX, iY) with no player: use the
        # plot owner instead.
        iPlayer = -1
        try:
            iPlayer = int(CyMap().plot(iX, iY).getOwner())
        except:
            iPlayer = -1
        active_id = _active_player_id()
        if active_id < 0 or iPlayer != active_id:
            return
        iname = u""
        try:
            iname = _description(_context().getImprovementInfo(iImprovement))
        except:
            iname = u""
        _CHRONICLE_BUFFER.append({"type": "improvementBuilt", "headline": u"Built %s" % (iname,), "isPlayerInvolved": True})
    except:
        _log("improvementBuilt hook failed: %s" % _exc_text())


def _on_project_built(argsList):
    try:
        city = argsList[0]
        if len(argsList) > 1:
            iProject = int(argsList[1])
        else:
            iProject = -1
        iPlayer = -1
        try:
            iPlayer = int(city.getOwner())
        except:
            iPlayer = -1
        active_id = _active_player_id()
        if active_id < 0 or iPlayer != active_id:
            return
        pname = u""
        try:
            pname = _description(_context().getProjectInfo(iProject))
        except:
            pname = u""
        _CHRONICLE_BUFFER.append({"type": "projectBuilt", "headline": u"Completed %s" % (pname,), "isPlayerInvolved": True})
    except:
        _log("projectBuilt hook failed: %s" % _exc_text())


def _on_vassal_state(argsList):
    try:
        if len(argsList) > 0:
            iMaster = int(argsList[0])
        else:
            iMaster = -1
        if len(argsList) > 1:
            iVassal = int(argsList[1])
        else:
            iVassal = -1
        if len(argsList) > 2:
            bVassal = bool(argsList[2])
        else:
            bVassal = True
        # BTS signature: (iMasterTeam, iVassalTeam, bVassal) -- TEAM ids.
        active_id = _active_player_id()
        if active_id < 0:
            return
        try:
            my_team = int(_context().getPlayer(active_id).getTeam())
        except:
            return
        # Only log if we are involved.
        if iMaster != my_team and iVassal != my_team:
            return
        vname = u"vassal"
        mname = u"master"
        try:
            if iVassal >= 0:
                vleader = _context().getTeam(iVassal).getLeaderID()
                vname = _description(_context().getLeaderHeadInfo(_context().getPlayer(vleader).getLeaderType()))
        except:
            pass
        try:
            if iMaster >= 0:
                mleader = _context().getTeam(iMaster).getLeaderID()
                mname = _description(_context().getLeaderHeadInfo(_context().getPlayer(mleader).getLeaderType()))
        except:
            pass
        if bVassal:
            _CHRONICLE_BUFFER.append({"type": "vassalState", "headline": u"%s becomes vassal of %s" % (vname, mname), "isPlayerInvolved": True})
        else:
            _CHRONICLE_BUFFER.append({"type": "vassalState", "headline": u"%s freed from %s" % (vname, mname), "isPlayerInvolved": True})
    except:
        _log("vassalState hook failed: %s" % _exc_text())


def _on_player_change_state_religion(argsList):
    try:
        if len(argsList) > 0:
            iPlayer = int(argsList[0])
        else:
            iPlayer = -1
        if len(argsList) > 1:
            iNewReligion = int(argsList[1])
        else:
            iNewReligion = -1
        active_id = _active_player_id()
        if active_id < 0 or iPlayer != active_id:
            return
        rname = u""
        try:
            rname = _unicode_type(_context().getReligionInfo(iNewReligion).getDescription())
        except:
            rname = u""
        _CHRONICLE_BUFFER.append({"type": "stateReligion", "headline": u"State religion changed to %s" % (rname,), "isPlayerInvolved": True})
    except:
        _log("playerChangeStateReligion hook failed: %s" % _exc_text())


def _on_unit_built(argsList):
    try:
        city = argsList[0]
        if len(argsList) > 1:
            unit = argsList[1]
        else:
            unit = None
        if unit is None:
            return
        owner = -1
        try:
            owner = int(unit.getOwner())
        except:
            owner = -1
        active_id = _active_player_id()
        if active_id < 0 or owner != active_id:
            return
        # Only log special units: slaves, heroes, etc.
        uname = u""
        try:
            uname = _description(_context().getUnitInfo(unit.getUnitType()))
        except:
            uname = u""
        low = uname.lower()
        if "slave" in low or "hero" in low:
            _CHRONICLE_BUFFER.append({"type": "unitBuilt", "headline": u"Built %s" % (uname,), "isPlayerInvolved": True})
    except:
        _log("unitBuilt hook failed: %s" % _exc_text())


def _on_unit_killed(argsList):
    try:
        if len(argsList) > 0:
            pUnit = argsList[0]
        else:
            pUnit = None
        if pUnit is None:
            return
        # BTS signature: (pUnit, iAttacker) -- iAttacker is a PLAYER id.
        killer_owner = -1
        try:
            if len(argsList) > 1:
                killer_owner = int(argsList[1])
        except:
            killer_owner = -1
        owner = -1
        try:
            owner = int(pUnit.getOwner())
        except:
            owner = -1
        active_id = _active_player_id()
        # Log if our unit was killed or we killed an enemy unit.
        if active_id < 0:
            return
        if owner == active_id or killer_owner == active_id:
            uname = u""
            try:
                uname = _description(_context().getUnitInfo(pUnit.getUnitType()))
            except:
                uname = u""
            if owner == active_id:
                _CHRONICLE_BUFFER.append({"type": "unitKilled", "headline": u"Lost %s" % (uname,), "isPlayerInvolved": True})
            else:
                _CHRONICLE_BUFFER.append({"type": "unitKilled", "headline": u"Killed %s" % (uname,), "isPlayerInvolved": True})
    except:
        _log("unitKilled hook failed: %s" % _exc_text())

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
    try:
        _flush_events()
    except:
        _log("flushEvents failed: %s" % _exc_text())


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
    try:
        _flush_events(1)
    except:
        _log("flushEvents failed: %s" % _exc_text())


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


def _restore_console_redirects():
    """Civ IV reloads all Python when a save is loaded after .py files changed
    (e.g. after deploy.py). That reload skips CvAppInterface.init(), leaving a
    bare stdout writer that fails on unicode, so every AND2 pyPrint of a city
    name raises ("Error in cityGrowth event handler ... this constructor takes
    no arguments"). Reinstall the game's own redirects if they are missing."""
    try:
        import sys
        import CvUtil
        if not isinstance(sys.stdout, CvUtil.RedirectDebug):
            sys.stdout = CvUtil.RedirectDebug()
            _log("restored CvUtil.RedirectDebug on sys.stdout")
        if not isinstance(sys.stderr, CvUtil.RedirectError):
            sys.stderr = CvUtil.RedirectError()
            _log("restored CvUtil.RedirectError on sys.stderr")
    except:
        pass


def init():
    """Entry point referenced by <init module="Civ4InfoBarExporter"/>."""
    _restore_console_redirects()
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
        # Phase 4 buffered event hooks.
        try:
            manager.addEventHandler("combatResult", _on_combat_result)
        except:
            pass
        try:
            manager.addEventHandler("buildingBuilt", _on_building_built)
        except:
            pass
        try:
            manager.addEventHandler("techAcquired", _on_tech_acquired)
        except:
            pass
        try:
            manager.addEventHandler("changeWar", _on_change_war)
        except:
            pass
        try:
            manager.addEventHandler("greatPersonBorn", _on_great_person_born)
        except:
            pass
        for _ev, _handler in (
            ("cityBuilt", _on_city_built),
            ("cityAcquired", _on_city_acquired),
            ("cityRazed", _on_city_razed),
            ("goldenAge", _on_golden_age),
            ("endGoldenAge", _on_end_golden_age),
            ("religionFounded", _on_religion_founded),
            ("religionSpread", _on_religion_spread),
            ("corporationFounded", _on_corporation_founded),
            ("unitPromoted", _on_unit_promoted),
            ("unitUpgraded", _on_unit_upgraded),
            ("cityGrowth", _on_city_growth),
            ("cultureExpansion", _on_culture_expansion),
            ("firstContact", _on_first_contact),
            ("goodyReceived", _on_goody_received),
            ("improvementBuilt", _on_improvement_built),
            ("projectBuilt", _on_project_built),
            ("vassalState", _on_vassal_state),
            ("playerChangeStateReligion", _on_player_change_state_religion),
            ("unitBuilt", _on_unit_built),
            ("unitKilled", _on_unit_killed),
        ):
            try:
                manager.addEventHandler(_ev, _handler)
            except:
                pass
        # Monkey-patch CyInterface.addMessage to capture the in-game event log
        # (city growth, wonders, random events, slave revolts, worst enemy, etc.).
        try:
            import CvPythonExtensions as _cpe
            _iface = _cpe.CyInterface
            _orig_add_message = _iface.addMessage
            def _patched_add_message(self, *args, **kwargs):
                try:
                    if len(args) >= 4:
                        _msg = args[3]
                        _player = args[0]
                        if _msg is not None:
                            try:
                                _text = _unicode_type(_msg)
                            except:
                                _text = u""
                            if _text.strip():
                                _aid = _active_player_id()
                                if _aid < 0 or _player == _aid or _player == -1 or _player is None:
                                    _CHRONICLE_BUFFER.append({
                                        "type": "gameMessage",
                                        "headline": _text,
                                        "isPlayerInvolved": (_player == _aid),
                                    })
                except:
                    pass
                try:
                    return _orig_add_message(self, *args, **kwargs)
                except:
                    try:
                        return _orig_add_message(self, *args)
                    except:
                        return None
            _iface.addMessage = _patched_add_message
            _log("addMessage patched for event-log capture")
        except:
            _log("addMessage patch failed: %s" % _exc_text())
        _log("registered (Ctrl+Shift+I forces a snapshot)")
    except:
        _log("init failed: %s" % _exc_text())
