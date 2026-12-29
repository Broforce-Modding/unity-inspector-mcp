let toolArgumentsMemo = null;

export function toolArguments() {
  toolArgumentsMemo ??= new Map(
    toolDefinitions().map((tool) => [tool.name, tool.inputSchema.properties ?? {}])
  );
  return toolArgumentsMemo;
}

export function toolDefinitions({ launchHelp = "", instances = false, platform = process.platform } = {}) {
  const playerNum = { type: "integer", description: "0-3 (default: 0), or -1 for every active player" };
  const slot = { type: "integer", description: "0-3 (default: 0)" };
  return [
      {
        name: "ping",
        description: "Check that the game answers; mainThreadAnswered false means its main thread is hung or busy.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "list_gameobjects",
        description: "List the root GameObjects of the loaded scenes, DontDestroyOnLoad included.",
        inputSchema: {
          type: "object",
          properties: {
            includeInactive: { type: "boolean", default: true },
            maxResults: { type: "integer", default: 25 },
          },
        },
      },
      {
        name: "inspect_gameobject",
        description: "Inspect a GameObject by path or instanceId: its components and children; 'detailed' adds each component's members.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "e.g. '/Player'" },
            instanceId: { type: "integer" },
            detailed: { type: "boolean", default: false },
          },
        },
      },
      {
        name: "inspect_component",
        description: "Read a component's fields, properties and methods, on a GameObject by path or instanceId.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            instanceId: { type: "integer" },
            componentType: { type: "string" },
            memberPath: {
              type: "string",
              description: "Read only this member: a dotted path, numbers indexing lists, e.g. 'weapon.damage'",
            },
          },
          required: ["componentType"],
        },
      },
      {
        name: "query_gameobjects",
        description: "Search scene GameObjects by name pattern, component type, or both; componentType matches subclasses and interface implementers too.",
        inputSchema: {
          type: "object",
          properties: {
            namePattern: { type: "string", description: "* or ? glob, else substring" },
            componentType: { type: "string" },
            includeInactive: { type: "boolean", default: true },
            maxResults: { type: "integer", default: 100 },
          },
        },
      },
      {
        name: "inspect_player",
        description: "Read each player slot's bro, position and state.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "list_enemies",
        description: "List the loaded level's enemies, vehicles, boss pieces and corpses included: name, type, x, y and health each, 0 or less for a corpse; detail adds RocketLib's unitType and category and the game's isMook.",
        inputSchema: {
          type: "object",
          properties: {
            detail: { type: "boolean" },
          },
        },
      },
      {
        name: "take_screenshot",
        description: "Screenshot the game and return its path, keeping only the newest 50.",
        inputSchema: {
          type: "object",
          properties: {
            highlight: {
              type: ["string", "object"],
              properties: {
                x: { type: "number" },
                y: { type: "number" },
                width: { type: "number" },
                height: { type: "number" },
              },
              description: "Outline in this shot: a GameObject path, {instanceId}, or a rectangle in world units, x/y its bottom-left corner",
            },
            backdrop: {
              type: ["boolean", "string"],
              description: "Only characters, guns and effects, on a flat color: true (#FF00FF) or #RRGGBB",
            },
          },
        },
      },
      {
        name: "execute_code",
        description: "Run C# in the game: statements, and 'return expr;' or a trailing expression for the result. Locals do not persist between calls; use static members for that. Code running past 9s of CPU time is stopped at its next loop or call. Imports System, System.{Collections, Collections.Generic, IO, Linq, Reflection, Text}, UnityEngine, HarmonyLib, Unity_Inspector_Mod; other namespaces need a using or full name. Private and internal members and types are reachable. Math is the game's class: use System.Math or Mathf. string.Join takes a string[]: call .ToArray().",
        inputSchema: {
          type: "object",
          properties: {
            code: { type: "string" },
          },
          required: ["code"],
        },
      },
      {
        name: "modify_component",
        description: "Write a component's fields and properties, private and static included, on a GameObject by path or instanceId. 'success' is true when any member was written; read 'errors' for the rest.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            instanceId: { type: "integer" },
            component: { type: "string" },
            properties: {
              type: "object",
              minProperties: 1,
              description: "Values by member; keys may be dotted paths into nested members, e.g. 'gun.damage'",
            },
          },
          required: ["component", "properties"],
        },
      },
      {
        name: "teleport_player",
        description: "Move a player's bro to x, y in world units, zeroing its velocity.",
        inputSchema: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            playerNum,
          },
          required: ["x", "y"],
        },
      },
      {
        name: "set_player_health",
        description: "Set a player's health; 0 or less kills the bro.",
        inputSchema: {
          type: "object",
          properties: {
            health: { type: "integer" },
            playerNum,
          },
          required: ["health"],
        },
      },
      {
        name: "spawn_entity",
        description: "Spawn a unit at a world position in the loaded level. `Baneling` is the theme's mosquito and `Screecher` its baneling; bros come from swap_bro.",
        inputSchema: {
          type: "object",
          properties: {
            type: {
              type: "string",
              description: "A RocketLib UnitType by enum or display name, or a villager or animal prefab name, ignoring case, spaces and punctuation; `Citizen` is the citizen a high-five needs",
            },
            x: { type: "number" },
            y: { type: "number" },
            xI: { type: "number", default: 0, description: "Initial x velocity" },
            yI: { type: "number", default: 0, description: "Initial y velocity, up positive" },
            ignoreSuppression: {
              type: "boolean",
              description: "Lift Utility Mod's disableEnemySpawn for this spawn",
            },
          },
          required: ["type", "x", "y"],
        },
      },
      {
        name: "trace_spawns",
        description: "Record the game's spawn calls: `start` traces `targets`, `read` returns records with `seq` above `since`, oldest first, `stop` ends the trace and clears them. Keeps 512 records per target. Any server reconnect, `restart_server`'s included, ends the trace.",
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["start", "read", "stop"] },
            targets: {
              type: "array",
              items: {
                type: "string",
                enum: [
                  "MapController.SpawnMook_Networked",
                  "MapController.SpawnMook_Local",
                  "ProjectileController.SpawnProjectileOverNetwork",
                  "Map.PlaceDoodad",
                ],
              },
              description: "Default: all but Map.PlaceDoodad",
            },
            since: { type: "integer" },
          },
          required: ["action"],
        },
      },
      {
        name: "set_game_speed",
        description: "Set the game's time scale; a scene load or cutscene resets it to 1.",
        inputSchema: {
          type: "object",
          properties: {
            speed: { type: "number" },
          },
          required: ["speed"],
        },
      },
      {
        name: "list_campaigns",
        description: "List the campaigns with their indices.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "go_to_level",
        description: "Load a campaign level and reply once it is in play or a cutscene holds it. A levelIndex past the campaign's end loads the Victory map.",
        inputSchema: {
          type: "object",
          properties: {
            campaignIndex: { type: "integer", description: "0-25" },
            levelIndex: { type: "integer", description: "0-based" },
          },
          required: ["campaignIndex", "levelIndex"],
        },
      },
      {
        name: "swap_bro",
        description: "Swap a player's bro for another at the same position, costing no life. Refused unless Swap Bros Mod is active.",
        inputSchema: {
          type: "object",
          properties: {
            broName: { type: "string", description: "As list_bros names it" },
            playerNum: slot,
            ignoreUnlocks: {
              type: "boolean",
              description: "Allow locked bros for this swap, including every installed custom bro, locked or disabled",
            },
            nextSpawn: {
              type: "boolean",
              description: "Set the bro the player spawns as next (on death, respawn or the next level) and leave the current one; not with ignoreUnlocks",
            },
          },
          required: ["broName"],
        },
      },
      {
        name: "list_bros",
        description: "List the bros swap_bro can use and each player's current bro; detail adds the full vanilla, Expendabros and unfinished rosters. Refused unless Swap Bros Mod is active.",
        inputSchema: {
          type: "object",
          properties: {
            playerNum: slot,
            detail: { type: "boolean" },
          },
        },
      },
      {
        name: "restart_level",
        description: "Restart the current level, clearing checkpoints and trigger state; replies once it is in play again or a cutscene holds it.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "simulate_input",
        description: "Press or hold input: exactly one of 'action', 'binding' (a mod key binding, '<mod id>/<binding name>'), 'sequence' (steps), 'tracks' (2-8 sequences run at once) or 'goTo' (drive the bro to a point by presses alone, or say why it stopped short; takes only 'fight' and 'player'). A step's 'cond' and the plan's 'until' work as in a test script. Only 'player''s controller reads it. Replies when the plan ends. A pause menu takes only its opener's input.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              description: "up, down, left, right, fire, jump, special, highFive (interact: high-fives, melees, flips the first switch within 16 units across and 24 up or down; a teleport door in range, a live grenade within 20 units or a citizen within 32 units takes it first, and a held grenade or mook or a running special blocks it), gesture, sprint, start (pause), cancel (a controller's back) or escape (the keyboard's Escape key)",
            },
            binding: { type: "string" },
            sequence: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  action: { type: "string", description: "Omit for a pure pause" },
                  binding: { type: "string" },
                  duration: { type: "integer", description: "Ms held (default: 50)" },
                  wait: { type: "integer", description: "Ms paused after" },
                },
              },
            },
            tracks: { type: "array" },
            until: { type: "object" },
            goTo: { type: "object", description: "{x, y} in world units" },
            fight: { type: "boolean", default: true, description: "goTo: attack enemies on the way" },
            duration: { type: "integer", description: "Ms held per press (default: 50)" },
            count: { type: "integer" },
            interval: { type: "integer", description: "Ms between presses (default: 200)" },
            player: { type: "integer" },
          },
        },
      },
      {
        name: "list_test_scripts",
        description: "List the test scripts run_test_script runs by name, with each one's title, step count and arg names; detail adds descriptions, arg defaults and paths.",
        inputSchema: {
          type: "object",
          properties: {
            detail: { type: "boolean" },
          },
        },
      },
      {
        name: "wait_for_game",
        description: "Wait until the game answers with no scene loading or fading to another and no finished level about to switch.",
        inputSchema: {
          type: "object",
          properties: {
            timeout: { type: "number", description: "Seconds (default: 60)" },
            interval: { type: "number" },
            menu: { type: "string", description: "Also wait until this `Menu` class takes input" },
          },
        },
      },
      {
        name: "game_state",
        description: "Read the loaded level, game mode, players and the game this server is pointed at. Every level is the same Unity scene: campaignName and levelIndex name the level. detail adds " +
          (instances ? "the instance's folders, the log paths and the running instances." : "the log paths."),
        inputSchema: {
          type: "object",
          properties: {
            detail: { type: "boolean" },
          },
        },
      },
      {
        name: "read_log",
        description: "Read the game's log: Unity's player log, which carries the mod lines, else Unity Mod Manager's log.",
        inputSchema: {
          type: "object",
          properties: {
            lines: { type: "integer", description: "Newest lines returned (default: 50; with onlyNew, all new ones, 20 on a baseline)" },
            filter: { type: "string", description: "Case-insensitive substring" },
            onlyNew: {
              type: "boolean",
              description: "Only the lines since the last onlyNew call; the first call, and one after the file changed, returns the file's last lines as a baseline",
            },
            reset: { type: "boolean", description: "With onlyNew: move the position to the end of the log" },
          },
        },
      },
      {
        name: "run_test_script",
        description: "Run a JSON test script of game tool calls. The reply lists each failed step with a short preview; resultsFile holds every step's full result.",
        inputSchema: {
          type: "object",
          properties: {
            script: { type: "string", description: "A list_test_scripts name or an absolute path" },
            args: { type: "object", description: "Values for the script's {{name}} placeholders" },
            clip: { type: "string", description: "Absolute folder for the record steps' files" },
          },
          required: ["script"],
        },
      },
      {
        name: "execute_script",
        description: "Compile and run a C# script file under execute_code's rules; list_scripts lists the library. Full classes, MonoBehaviours and Harmony patches work. An optional Main() runs it and Unload() cleans up. ScriptContext gives Harmony instances and logging.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Library script name or absolute path to a .cs file" },
            args: { type: "object", description: "Passed to the script via ScriptContext.Args" },
            compileOnly: { type: "boolean", description: "Compile without running" },
          },
          required: ["path"],
        },
      },
      {
        name: "list_scripts",
        description: "List the C# script library execute_script runs by name, with each script's arg names; detail adds descriptions, tags, arg text and paths.",
        inputSchema: {
          type: "object",
          properties: {
            detail: { type: "boolean" },
          },
        },
      },
      {
        name: "unload_script",
        description: "Unload a C# script: runs its Unload() and removes its Harmony patches and tracked GameObjects.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "As execute_script's path, or a loaded script's name" },
          },
          required: ["path"],
        },
      },
      {
        name: "capture_animations",
        description:
          "Sweep a bro's animation states with the game clock stopped, writing one PNG strip per state, " +
          "`capture.json` and `report.md` (each frame's sheet cell against the state list) into `out`; replies with a summary and the report's path.",
        inputSchema: {
          type: "object",
          properties: {
            out: { type: "string", description: "Absolute directory" },
            gameOut: { type: "string", description: "out as the game's filesystem sees it, where that differs (Proton, WSL)" },
            bro: { type: "string", description: "Bro to swap to first, as list_bros names it" },
            level: { type: "string", description: "Level to load first, CAMPAIGN:LEVEL" },
            states: {
              type: ["array", "string"],
              items: { type: "string" },
              description: "State lists layered in order, later entries winning: the server's list names or absolute paths (default: base-states.json)",
            },
            settle: { type: "number", description: "Seconds after the level's player spawns (default: 3)" },
            swapTimeout: { type: "number", description: "Seconds for the swap (default: 15)" },
            timeout: { type: "number", description: "Seconds per wait, and per state swept (default: 60)" },
            player: { type: "integer" },
            box: { type: "number", description: "Crop-box half-size in world units; cells are 8*box px (default: 24)" },
            includeLethal: { type: "boolean", description: "Also sweep states that pin the bro dead" },
            allowSideEffects: { type: "boolean", description: "Let animations fire real specials/attacks" },
            only: { type: "array", items: { type: "string" }, description: "Only these states, in list order" },
            backdrop: { type: ["boolean", "string"], description: "As take_screenshot's backdrop" },
          },
          required: ["out"],
        },
      },
      {
        name: "launch_game",
        description: "Launch Broforce, wait for it to answer with its startup scene loads done, and point this server at it" +
          (instances
            ? ": by default this session's own game instance (own profile, saves and port), with steam: true the user's game."
            : ".") +
          " A running game is pointed at, not relaunched, unless restart: true." + launchHelp,
        inputSchema: {
          type: "object",
          properties: {
            steam: { type: "boolean" },
            vanilla: {
              type: "boolean",
              description: "Launch without mods; the call returns once the game has started",
            },
            restart: { type: "boolean" },
            launchArgs: {
              type: "string",
              description: `Arguments appended to the launch, tokenized ${platform === 'win32' ? 'the Windows way' : 'with shell-style quoting'}` +
                (instances ? ": the instance launch by default, the user's game's with steam: true" : ""),
            },
            remote: {
              type: "object",
              properties: { host: { type: "string" }, port: { type: "integer" }, tokenFile: { type: "string" } },
              description: "Point at a game on another machine, launching nothing; tokenFile is a local copy of its token",
            },
          },
        },
      },
      {
        name: "stop_game",
        description: "Stop the game this server is pointed at, and nothing else.",
        inputSchema: {
          type: "object",
          properties: {
            remove: instances
              ? { type: "boolean", description: "After stopping, delete this session's instance, its saves included, so the next launch starts it fresh" }
              : { type: "boolean" },
          },
        },
      },
  ];
}
