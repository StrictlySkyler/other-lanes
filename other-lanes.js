
let _;

let Lanes;
let Harbors;
let Shipments;

const name = 'other lanes';
const pkgs = ['lodash'];


const prune_followup = (lane, observers, complete, downstream) => {
  console.log(
    `Pruning unused followup "${lane.followup.name}" from tracking` +
    ` due to non-zero exit from ${lane.name}`
  );
  observers[lane.followup._id]?.stop?.();
  delete observers[lane.followup._id];
  delete complete[lane.followup._id];
  _.remove(downstream, (followup) => {
    return followup._id == lane.followup._id;
  });
  if (lane.followup?.followup) {
    prune_followup(lane.followup, observers, complete, downstream);
  }
  if (lane.salvage_plan?.salvage_plan) {
    prune_salvage_plan(lane.salvage_plan, observers, complete, downstream);
  }
};

const prune_salvage_plan = (lane, observers, complete, downstream) => {
  console.log(
    `Pruning unused salvage plan "${lane.salvage_plan.name}" from tracking` +
    ` due to successful exit from ${lane.name}`
  );

  observers[lane.salvage_plan._id]?.stop();
  delete observers[lane.salvage_plan._id];
  delete complete[lane.salvage_plan._id];
  _.remove(downstream, (salvage_plan) => {
    return salvage_plan._id == lane.salvage_plan._id;
  });
  if (lane.followup?.followup) {
    prune_followup(lane.followup, observers, complete, downstream);
  }
  if (lane.salvage_plan?.salvage_plan) {
    prune_salvage_plan(lane.salvage_plan, observers, complete, downstream);
  }
};

const stop_observers = function (observers) {
  _.each(observers, (handle) => handle?.stop?.());
};

const check_completion = function (
  ref_lane,
  complete,
  targets,
  downstream,
  total_complete,
  exit_code,
  manifest,
  observers,
  run_state
) {
  if (run_state.ended) return true;
  if (run_state.last_complete_count !== total_complete.count) {
    run_state.last_complete_count = total_complete.count;
    console.log('Checking completion for lane:', ref_lane.name);
  }
  let all_shipments_successful = _.every(complete, function (value) {
    return value === 0;
  });
  let total_length = targets.length + downstream.length;
  if (total_complete.count == total_length && all_shipments_successful) {
    console.log('Shipment successful for lane:', ref_lane.name);
    exit_code = 0;
  }

  if (total_complete.count == total_length) {
    console.log('Ending shipment for lane:', ref_lane.name);
    run_state.ended = true;
    stop_observers(observers);
    H.end_shipment(ref_lane, exit_code, manifest);
  }

  return all_shipments_successful;
};

const collect_downstream = async function (target_lane) {
  let collected = [];

  if (target_lane.followup) {
    let followup_lane = await Lanes.findOneAsync(target_lane.followup._id);

    if (followup_lane) {
      collected.push(followup_lane);
      collected = collected.concat(await collect_downstream(followup_lane));
    }
  }

  if (target_lane.salvage_plan) {
    let salvage_plan_lane = await Lanes.findOneAsync(
      target_lane.salvage_plan._id
    );

    if (salvage_plan_lane) {
      collected.push(salvage_plan_lane);
      collected = collected.concat(await collect_downstream(salvage_plan_lane));
    }
  }

  return _.uniqBy(collected, '_id');
};

const verify_lane_key = function (value, key) {
  if (
    value &&
    key != 'shipment_start_date' &&
    key != 'prior_manifest' &&
    key != 'follow_charter' &&
    key != 'shipment_id' &&
    key != 'timestamp'
  ) return true;

  return false;
};

const collect_target_lists = async function (manifest, targets, downstream) {
  for (const [key, value] of Object.entries(manifest)) {
    let target_lane;

    if ( verify_lane_key(value, key) ) {
      target_lane = await Lanes.findOneAsync(key);
      if (target_lane) {
        targets.push(target_lane);
      }
    }

    if (target_lane && manifest.follow_charter) {
      downstream = downstream.concat(await collect_downstream(target_lane));
    }
  }
  return { targets, downstream };
};

const check_shipment_status = async function (
  lane_id,
  ref_shipment,
  updated_shipment,
  observer,
  total_complete,
  observers,
  complete,
  targets,
  downstream,
  exit_code,
  manifest,
  ref_lane,
  run_state
) {
  if (run_state.ended) return true;
  let lane = await Lanes.findOneAsync(lane_id);
  if (!lane) return false;

  if (
    updated_shipment.active == false &&
    (updated_shipment.exit_code == 0 || updated_shipment.exit_code) &&
    complete[lane_id] === false
  ) {
    total_complete.count++;
    complete[lane_id] = updated_shipment.exit_code;

    let shipment_link = `/lanes/${
      lane.name
    }/ship/${
      updated_shipment.start
    }`;
    let link_classes = `exit-code code-${updated_shipment.exit_code}`;
    let result = `<a
      class="${link_classes}"
      href="${shipment_link}"
    >Lane "${
  lane.name
}" exited with code: ${
  updated_shipment.exit_code
}</a>`;

    const date = new Date().toISOString().replace(/\./g, '_');

    switch (updated_shipment.exit_code) {
      case 0:
        if (lane.salvage_plan) {
          prune_salvage_plan(lane, observers, complete, downstream);
        }
        break;
      default:
        if (lane.followup) {
          prune_followup(lane, observers, complete, downstream);
        }
        break;
    }
    if (observer && typeof observer.stop === 'function') observer.stop();

    const shipment = await Shipments.findOneAsync(
      { _id: ref_shipment._id },
      { fields: { stdout: 1 } }
    );
    if (shipment) {
      const stdout = shipment.stdout || {};
      const previous = stdout[date];
      const next = previous ? `${previous}\n${result}` : result;
      await Shipments.updateAsync(
        shipment._id,
        { $set: { [`stdout.${date}`]: next } }
      );
    }
  }

  if (updated_shipment.exit_code) {
    run_state.ended = true;
    stop_observers(observers);
    H.end_shipment(ref_lane, updated_shipment.exit_code, manifest);
    return true;
  }

  return check_completion(
    ref_lane,
    complete,
    targets,
    downstream,
    total_complete,
    exit_code,
    manifest,
    observers,
    run_state
  );
};

const observe_targets = function (
  targets,
  downstream,
  complete,
  observers,
  ref_shipment,
  total_complete,
  exit_code,
  manifest,
  ref_lane,
  start_date,
  run_state
) {
  let the_observed = targets.concat(downstream);

  _.each(the_observed, function (observed) {
    complete[observed._id] = false;

    const cursor = Shipments.find({ lane: observed._id, start: start_date });
    let handle;
    handle = cursor.observeChanges({
      changed: async function (id) {
        // Fetch the full document when it changes
        const updated_shipment = await Shipments.findOneAsync(id);
        if (!updated_shipment) return;

        let lane_id = updated_shipment.lane;
        await check_shipment_status(
          lane_id,
          ref_shipment,
          updated_shipment,
          handle,
          total_complete,
          observers,
          complete,
          targets,
          downstream,
          exit_code,
          manifest,
          ref_lane,
          run_state
        );
      },
    });
    observers[observed._id] = handle;
  });
  return observers;
};

const start_shipments = async (targets, start_date) => {
  for (const target_lane of targets) {
    const harbor = await Harbors.findOneAsync(target_lane.type);
    if (harbor && harbor.lanes && harbor.lanes[target_lane._id]) {
      let target_manifest = harbor.lanes[target_lane._id].manifest;
      H.start_shipment(target_lane._id, target_manifest, start_date);
    }
  }
};

module.exports = {
  prune_followup,
  prune_salvage_plan,
  check_completion,
  collect_downstream,
  verify_lane_key,
  collect_target_lists,
  check_shipment_status,
  observe_targets,
  start_shipments,
  next: () => (_ = require('lodash')),

  render_input: async function (values, rendered_lane) {
    let lanes = (await Lanes.find({}, { sort: { name: 1 } }).fetchAsync())
      .map((lane) => {
        if (rendered_lane && lane._id != rendered_lane._id) {
          return `
          <li>
            <label>
              <input
                name=${lane._id}
                type=checkbox
                ${values && values[lane._id] ? 'checked' : ''}
              >
              ${lane.name}
            </label>
          </li>
        `;
        }
        return ``;
      }).join('');

    if (! lanes.length) return '<p>(No other lanes found.)</p>';

    return `
      <p>To which other lanes would you like to ship?</p>
      <ul class="lane-input-list">
        ${lanes}
      </ul>
      <label>
        <input
          name=follow_charter
          type=checkbox
          ${values && values.follow_charter ? 'checked' : ''}
        >
        Follow Charter?
      </label>
    `;
  },

  render_work_preview: async function (manifest) {
    const lanePromises = Object.keys(manifest).map(async (key) => {
      if (manifest[key] == 'on') {
        const lane = await Lanes.findOneAsync(key);
        if (lane) {
          return `
            <li>
              <a
                href="/lanes/${lane.name}/ship"
                class="success button"
              >${lane.name}</a>
              <a
                href="/lanes/${lane.name}/charter"
                class="button"
              >charter</a>
            </li>
          `;
        }
      }
      return '';
    });
    const laneHtmls = await Promise.all(lanePromises);

    return `
      <p>This shipment will start shipments to the following lanes:</p>
      <ul class="other-lane-list">
        ${laneHtmls.join('')}
      </ul>
      <p>Each of these lanes' charter will ${
  manifest.follow_charter ? '' : '<em>not</em> '
}be tracked.</p>
    `;
  },

  register: function (lanes, users, harbors, shipments) {
    Lanes = lanes;
    Users = users;
    Harbors = harbors;
    Shipments = shipments;

    return { name, pkgs };
  },

  update: function (lane, values) {
    if (! values[lane._id]) return true;

    return false;
  },

  work: async function (ref_lane, manifest) {

    let ref_shipment = await Shipments.findOneAsync(manifest.shipment_id);
    let total_complete = { count: 0 };
    let complete = {};
    let observers = {};
    let targets = [];
    let downstream = [];
    let exit_code = 1;
    const start_date = ref_shipment?.start || manifest.shipment_start_date;
    const run_state = { ended: false };

    const lists = await collect_target_lists(manifest, targets, downstream);
    targets = lists.targets;
    downstream = lists.downstream;

    observe_targets(
      targets,
      downstream,
      complete,
      observers,
      ref_shipment,
      total_complete,
      exit_code,
      manifest,
      ref_lane,
      start_date,
      run_state
    );

    await start_shipments(targets, start_date);

    return manifest;
  },
};
