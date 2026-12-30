package api

import (
	"encoding/json"
	"time"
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
	item, err := a.pathItem()
	if err != nil {
		return nil, err
	}
	if item.Kind != "device" {
		return nil, agentInvalid("普通家具没有遥测数据。")
	}
	result := agentInsights{Readings: []agentReading{}, Recent: []agentReading{}}
	rows, err := a.tx.Query(a.ctx, `
        SELECT cs.capability_key,cs.value,cs.updated_at,cs.source
        FROM capability_state cs JOIN item i ON i.id=cs.item_id
        WHERE i.household_id=$1 AND i.id=$2
          AND cs.capability_key IN ('on','brightness','color_temp','target_temp','position','volume',
            'temperature','humidity','illuminance','occupied','open','locked','device_temperature','overheated','power_w')
          AND (cs.capability_key NOT IN ('device_temperature','overheated','power_w') OR cs.source='device')
          AND cs.source<>'timeout' AND jsonb_typeof(cs.value) IN ('number','boolean') ORDER BY cs.capability_key`, a.home, item.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var r agentReading
		if err := rows.Scan(&r.Key, &r.Value, &r.At, &r.Source); err != nil {
			return nil, err
		}
		result.Readings = append(result.Readings, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	from := a.now.Add(-30 * time.Minute)
	result.WindowStart, result.WindowEnd = from, a.now
	// Count only the viewer's successful on/off requests. A successful
	// command can be a no-op. It does not prove a physical transition.
	err = a.tx.QueryRow(a.ctx, `WITH recent AS (
	    SELECT target,created_at,id FROM command_log
	    WHERE household_id=$1 AND item_id=$2 AND created_by=$3 AND status='ok'
	      AND capability_key='on' AND target IN ('true'::jsonb,'false'::jsonb)
	      AND created_at BETWEEN $4 AND $5
	    ORDER BY created_at DESC,id DESC LIMIT 502)
	    SELECT count(*) FILTER (WHERE target='true'::jsonb),
	           count(*) FILTER (WHERE target='false'::jsonb),(SELECT count(*)>501 FROM recent)
	    FROM (SELECT target FROM recent ORDER BY created_at DESC,id DESC LIMIT 501) counted`,
		a.home, item.ID, a.user, from, a.now).
		Scan(&result.CommandsOn, &result.CommandsOff, &result.CommandsPartial)
	if err != nil {
		return nil, err
	}
	series, err := a.tx.Query(a.ctx, `WITH samples AS (
        (SELECT id,value,source,recorded_at FROM state_history
          WHERE item_id=$2 AND capability_key='on' AND recorded_at<$3
          ORDER BY recorded_at DESC,id DESC LIMIT 1)
        UNION ALL
        (SELECT id,value,source,recorded_at FROM state_history
          WHERE item_id=$2 AND capability_key='on' AND recorded_at BETWEEN $3 AND $4
          ORDER BY recorded_at DESC,id DESC LIMIT 502))
        SELECT CASE WHEN jsonb_typeof(value)='boolean' THEN value::boolean END,source,recorded_at
        FROM samples WHERE EXISTS(SELECT 1 FROM item WHERE id=$2 AND household_id=$1)
        ORDER BY recorded_at DESC,id DESC`, a.home, item.ID, from, a.now)
	if err != nil {
		return nil, err
	}
	defer series.Close()
	var newer *bool
	var reported bool
	result.MissingBaseline = true
	for series.Next() {
		var value *bool
		var source string
		var at time.Time
		if err := series.Scan(&value, &source, &at); err != nil {
			return nil, err
		}
		boundary := at.Before(from)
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
	return result, series.Err()
}
