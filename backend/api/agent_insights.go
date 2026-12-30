package api

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type agentReading struct {
	Key    string          `json:"key"`
	Value  json.RawMessage `json:"value"`
	At     time.Time       `json:"at"`
	Source string          `json:"source"`
}

type agentInsights struct {
	WindowStart     time.Time      `json:"windowStart"`
	WindowEnd       time.Time      `json:"windowEnd"`
	Samples         int            `json:"samples"`
	MissingBaseline bool           `json:"missingBaseline"`
	InvalidSamples  int            `json:"invalidSamples"`
	HistoryLimited  bool           `json:"historyLimited"`
	Readings        []agentReading `json:"readings"`
	Recent          []agentReading `json:"recent"`
	Starts          int            `json:"starts"`
	Stops           int            `json:"stops"`
	ReportedStarts  int            `json:"reportedStarts"`
	ReportedStops   int            `json:"reportedStops"`
	CommandsOn      int            `json:"commandsOn"`
	CommandsOff     int            `json:"commandsOff"`
	CommandsPartial bool           `json:"commandsPartial"`
	Partial         bool           `json:"partial"`
}

// Device-reported samples are observations, not successful command attempts.
// Include at most one boundary value, so a leading "on" is not counted as a
// transition unless the previous known value was off.
func (a *agentRequest) insights() (any, error) {
	id, err := uuid.Parse(chi.URLParam(a.req, "id"))
	if err != nil {
		return nil, agentMissing()
	}
	if err := a.checkItemAccess(id); err != nil {
		return nil, err
	}
	// Check ownership and type before requesting telemetry. A device detail
	// never needs the household's room labels or anyone's private notes.
	var kind string
	err = a.tx.QueryRow(a.ctx, `SELECT t.kind FROM item i JOIN item_type t ON t.key=i.type_key
	    WHERE i.household_id=$1 AND i.id=$2`, a.home, id).Scan(&kind)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, agentMissing()
	}
	if err != nil {
		return nil, err
	}
	if kind != "device" {
		return nil, agentInvalid("普通家具没有遥测数据。")
	}
	result := agentInsights{Readings: []agentReading{}, Recent: []agentReading{}}
	from := a.now.Add(-30 * time.Minute)
	result.WindowStart, result.WindowEnd = from, a.now
	// These independent reads share the same authorized, read-only snapshot.
	// Send them together on the existing connection, not on extra pool slots.
	var batch pgx.Batch
	batch.Queue(`
        SELECT cs.capability_key,cs.value,cs.updated_at,cs.source
        FROM capability_state cs JOIN item i ON i.id=cs.item_id
        WHERE i.household_id=$1 AND i.id=$2
          AND cs.capability_key IN ('on','brightness','color_temp','target_temp','position','volume',
            'temperature','humidity','illuminance','occupied','open','locked','device_temperature','overheated','power_w')
          AND (cs.capability_key NOT IN ('device_temperature','overheated','power_w') OR cs.source='device')
          AND cs.source<>'timeout' AND jsonb_typeof(cs.value) IN ('number','boolean') ORDER BY cs.capability_key`, a.home, id).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var r agentReading
			if err := rows.Scan(&r.Key, &r.Value, &r.At, &r.Source); err != nil {
				return err
			}
			result.Readings = append(result.Readings, r)
		}
		return rows.Err()
	})
	// Count only the viewer's successful on/off requests. A successful
	// command can be a no-op. It does not prove a physical transition.
	batch.Queue(`WITH recent AS (
	    SELECT target,created_at,id FROM command_log
	    WHERE household_id=$1 AND item_id=$2 AND created_by=$3 AND status='ok'
	      AND capability_key='on' AND target IN ('true'::jsonb,'false'::jsonb)
	      AND created_at BETWEEN $4 AND $5
	    ORDER BY created_at DESC,id DESC LIMIT 502)
	    SELECT count(*) FILTER (WHERE target='true'::jsonb),
	           count(*) FILTER (WHERE target='false'::jsonb),(SELECT count(*)>501 FROM recent)
	    FROM (SELECT target FROM recent ORDER BY created_at DESC,id DESC LIMIT 501) counted`,
		a.home, id, a.user, from, a.now).QueryRow(func(row pgx.Row) error {
		return row.Scan(&result.CommandsOn, &result.CommandsOff, &result.CommandsPartial)
	})
	batch.Queue(`WITH samples AS (
        (SELECT id,value,source,recorded_at FROM state_history
          WHERE item_id=$2 AND capability_key='on' AND recorded_at<$3
          ORDER BY recorded_at DESC,id DESC LIMIT 1)
        UNION ALL
        (SELECT id,value,source,recorded_at FROM state_history
          WHERE item_id=$2 AND capability_key='on' AND recorded_at BETWEEN $3 AND $4
          ORDER BY recorded_at DESC,id DESC LIMIT 502))
        SELECT CASE WHEN jsonb_typeof(value)='boolean' THEN value::boolean END,source,recorded_at
        FROM samples WHERE EXISTS(SELECT 1 FROM item WHERE id=$2 AND household_id=$1)
        ORDER BY recorded_at DESC,id DESC`, a.home, id, from, a.now).Query(result.observe)
	if err := a.tx.SendBatch(a.ctx, &batch).Close(); err != nil {
		return nil, err
	}
	return result, nil
}

func (result *agentInsights) observe(series pgx.Rows) error {
	var newer *bool
	var reported bool
	result.MissingBaseline = true
	for series.Next() {
		var value *bool
		var source string
		var at time.Time
		if err := series.Scan(&value, &source, &at); err != nil {
			return err
		}
		boundary := at.Before(result.WindowStart)
		if !boundary && result.Samples+result.InvalidSamples >= 501 {
			// The extra row detects truncation. Never pair the 501st value
			// with an older baseline across a gap in the returned samples.
			result.HistoryLimited = true
			break
		}
		if value == nil || source == "timeout" {
			value = nil
			if !boundary {
				result.InvalidSamples++
			}
		} else if boundary {
			result.MissingBaseline = false
		} else {
			result.Samples++
		}
		if newer != nil && *newer && value != nil && !*value {
			result.Starts++
			if reported {
				result.ReportedStarts++
			}
		}
		if newer != nil && !*newer && value != nil && *value {
			result.Stops++
			if reported {
				result.ReportedStops++
			}
		}
		if value != nil && !boundary && len(result.Recent) < 6 {
			b, _ := json.Marshal(*value)
			result.Recent = append(result.Recent, agentReading{"on", b, at, source})
		}
		newer = value
		reported = source == "device"
	}
	result.Partial = result.HistoryLimited || result.MissingBaseline || result.InvalidSamples > 0 || result.Samples == 0
	return series.Err()
}
