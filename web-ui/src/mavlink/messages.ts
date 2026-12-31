/**
 * MAVLink message definitions (subset needed by HGCS / QGC-parity UI).
 *
 * Source: generated 2026-12-31 from the official MAVLink message definitions
 *   https://raw.githubusercontent.com/mavlink/mavlink/master/message_definitions/v1.0/common.xml
 *   (+ minimal.xml, standard.xml, ardupilotmega.xml from the same directory)
 * Fields are stored in MAVLink *wire order*: base fields sorted by element
 * type size descending (stable for equal sizes), extension fields appended
 * in definition order. `crcExtra` is computed with the standard MAVLink
 * algorithm (X.25 CRC over "NAME " + "type name " per non-extension field
 * in wire order, plus array length byte) and was cross-checked against
 * 47 known CRC_EXTRA values (HEARTBEAT=50, SYS_STATUS=124, PARAM_VALUE=220,
 * COMMAND_LONG=152, MISSION_ITEM_INT=38, STATUSTEXT=83, ...).
 * `baseLength` is the payload length without extension fields; v2 payloads
 * may be zero-truncated below that and must be zero-padded on decode.
 */
export interface MavFieldDef { name: string; type: string }
export interface MavMessageDef {
  id: number; name: string; crcExtra: number;
  fields: MavFieldDef[]; baseLength: number; length: number;
}
type Raw = [number, string, number, number, [string, string][]];
const RAW: Raw[] = [
  [0, 'HEARTBEAT', 50, 9, [['custom_mode','uint32'], ['type','uint8'], ['autopilot','uint8'], ['base_mode','uint8'], ['system_status','uint8'], ['mavlink_version','uint8']]], // len 9 (minimal.xml)
  [1, 'SYS_STATUS', 124, 31, [['onboard_control_sensors_present','uint32'], ['onboard_control_sensors_enabled','uint32'], ['onboard_control_sensors_health','uint32'], ['load','uint16'], ['voltage_battery','uint16'], ['current_battery','int16'], ['drop_rate_comm','uint16'], ['errors_comm','uint16'], ['errors_count1','uint16'], ['errors_count2','uint16'], ['errors_count3','uint16'], ['errors_count4','uint16'], ['battery_remaining','int8'], ['onboard_control_sensors_present_extended','uint32'], ['onboard_control_sensors_enabled_extended','uint32'], ['onboard_control_sensors_health_extended','uint32']]], // len 43 (common.xml)
  [2, 'SYSTEM_TIME', 137, 12, [['time_unix_usec','uint64'], ['time_boot_ms','uint32']]], // len 12 (common.xml)
  [4, 'PING', 237, 14, [['time_usec','uint64'], ['seq','uint32'], ['target_system','uint8'], ['target_component','uint8']]], // len 14 (common.xml)
  [11, 'SET_MODE', 89, 6, [['custom_mode','uint32'], ['target_system','uint8'], ['base_mode','uint8']]], // len 6 (common.xml)
  [20, 'PARAM_REQUEST_READ', 214, 20, [['param_index','int16'], ['target_system','uint8'], ['target_component','uint8'], ['param_id','char[16]']]], // len 20 (common.xml)
  [21, 'PARAM_REQUEST_LIST', 159, 2, [['target_system','uint8'], ['target_component','uint8']]], // len 2 (common.xml)
  [22, 'PARAM_VALUE', 220, 25, [['param_value','float'], ['param_count','uint16'], ['param_index','uint16'], ['param_id','char[16]'], ['param_type','uint8']]], // len 25 (common.xml)
  [23, 'PARAM_SET', 168, 23, [['param_value','float'], ['target_system','uint8'], ['target_component','uint8'], ['param_id','char[16]'], ['param_type','uint8']]], // len 23 (common.xml)
  [24, 'GPS_RAW_INT', 24, 30, [['time_usec','uint64'], ['lat','int32'], ['lon','int32'], ['alt','int32'], ['eph','uint16'], ['epv','uint16'], ['vel','uint16'], ['cog','uint16'], ['fix_type','uint8'], ['satellites_visible','uint8'], ['alt_ellipsoid','int32'], ['h_acc','uint32'], ['v_acc','uint32'], ['vel_acc','uint32'], ['hdg_acc','uint32'], ['yaw','uint16']]], // len 52 (common.xml)
  [26, 'SCALED_IMU', 170, 22, [['time_boot_ms','uint32'], ['xacc','int16'], ['yacc','int16'], ['zacc','int16'], ['xgyro','int16'], ['ygyro','int16'], ['zgyro','int16'], ['xmag','int16'], ['ymag','int16'], ['zmag','int16'], ['temperature','int16']]], // len 24 (common.xml)
  [27, 'RAW_IMU', 144, 26, [['time_usec','uint64'], ['xacc','int16'], ['yacc','int16'], ['zacc','int16'], ['xgyro','int16'], ['ygyro','int16'], ['zgyro','int16'], ['xmag','int16'], ['ymag','int16'], ['zmag','int16'], ['id','uint8'], ['temperature','int16']]], // len 29 (common.xml)
  [29, 'SCALED_PRESSURE', 115, 14, [['time_boot_ms','uint32'], ['press_abs','float'], ['press_diff','float'], ['temperature','int16'], ['temperature_press_diff','int16']]], // len 16 (common.xml)
  [30, 'ATTITUDE', 39, 28, [['time_boot_ms','uint32'], ['roll','float'], ['pitch','float'], ['yaw','float'], ['rollspeed','float'], ['pitchspeed','float'], ['yawspeed','float']]], // len 28 (common.xml)
  [31, 'ATTITUDE_QUATERNION', 246, 32, [['time_boot_ms','uint32'], ['q1','float'], ['q2','float'], ['q3','float'], ['q4','float'], ['rollspeed','float'], ['pitchspeed','float'], ['yawspeed','float'], ['repr_offset_q','float[4]']]], // len 48 (standard.xml)
  [32, 'LOCAL_POSITION_NED', 185, 28, [['time_boot_ms','uint32'], ['x','float'], ['y','float'], ['z','float'], ['vx','float'], ['vy','float'], ['vz','float']]], // len 28 (common.xml)
  [33, 'GLOBAL_POSITION_INT', 104, 28, [['time_boot_ms','uint32'], ['lat','int32'], ['lon','int32'], ['alt','int32'], ['relative_alt','int32'], ['vx','int16'], ['vy','int16'], ['vz','int16'], ['hdg','uint16']]], // len 28 (standard.xml)
  [35, 'RC_CHANNELS_RAW', 244, 22, [['time_boot_ms','uint32'], ['chan1_raw','uint16'], ['chan2_raw','uint16'], ['chan3_raw','uint16'], ['chan4_raw','uint16'], ['chan5_raw','uint16'], ['chan6_raw','uint16'], ['chan7_raw','uint16'], ['chan8_raw','uint16'], ['port','uint8'], ['rssi','uint8']]], // len 22 (common.xml)
  [36, 'SERVO_OUTPUT_RAW', 222, 21, [['time_usec','uint32'], ['servo1_raw','uint16'], ['servo2_raw','uint16'], ['servo3_raw','uint16'], ['servo4_raw','uint16'], ['servo5_raw','uint16'], ['servo6_raw','uint16'], ['servo7_raw','uint16'], ['servo8_raw','uint16'], ['port','uint8'], ['servo9_raw','uint16'], ['servo10_raw','uint16'], ['servo11_raw','uint16'], ['servo12_raw','uint16'], ['servo13_raw','uint16'], ['servo14_raw','uint16'], ['servo15_raw','uint16'], ['servo16_raw','uint16']]], // len 37 (common.xml)
  [38, 'MISSION_WRITE_PARTIAL_LIST', 9, 6, [['start_index','int16'], ['end_index','int16'], ['target_system','uint8'], ['target_component','uint8'], ['mission_type','uint8']]], // len 7 (common.xml)
  [39, 'MISSION_ITEM', 254, 37, [['param1','float'], ['param2','float'], ['param3','float'], ['param4','float'], ['x','float'], ['y','float'], ['z','float'], ['seq','uint16'], ['command','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['frame','uint8'], ['current','uint8'], ['autocontinue','uint8'], ['mission_type','uint8']]], // len 38 (common.xml)
  [40, 'MISSION_REQUEST', 230, 4, [['seq','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['mission_type','uint8']]], // len 5 (common.xml)
  [41, 'MISSION_SET_CURRENT', 28, 4, [['seq','uint16'], ['target_system','uint8'], ['target_component','uint8']]], // len 4 (common.xml)
  [42, 'MISSION_CURRENT', 28, 2, [['seq','uint16'], ['total','uint16'], ['mission_state','uint8'], ['mission_mode','uint8'], ['mission_id','uint32'], ['fence_id','uint32'], ['rally_points_id','uint32']]], // len 18 (common.xml)
  [43, 'MISSION_REQUEST_LIST', 132, 2, [['target_system','uint8'], ['target_component','uint8'], ['mission_type','uint8']]], // len 3 (common.xml)
  [44, 'MISSION_COUNT', 221, 4, [['count','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['mission_type','uint8'], ['opaque_id','uint32']]], // len 9 (common.xml)
  [45, 'MISSION_CLEAR_ALL', 232, 2, [['target_system','uint8'], ['target_component','uint8'], ['mission_type','uint8']]], // len 3 (common.xml)
  [46, 'MISSION_ITEM_REACHED', 11, 2, [['seq','uint16']]], // len 2 (common.xml)
  [47, 'MISSION_ACK', 153, 3, [['target_system','uint8'], ['target_component','uint8'], ['type','uint8'], ['mission_type','uint8'], ['opaque_id','uint32']]], // len 8 (common.xml)
  [48, 'SET_GPS_GLOBAL_ORIGIN', 41, 13, [['latitude','int32'], ['longitude','int32'], ['altitude','int32'], ['target_system','uint8'], ['time_usec','uint64']]], // len 21 (common.xml)
  [49, 'GPS_GLOBAL_ORIGIN', 39, 12, [['latitude','int32'], ['longitude','int32'], ['altitude','int32'], ['time_usec','uint64']]], // len 20 (common.xml)
  [51, 'MISSION_REQUEST_INT', 196, 4, [['seq','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['mission_type','uint8']]], // len 5 (common.xml)
  [62, 'NAV_CONTROLLER_OUTPUT', 183, 26, [['nav_roll','float'], ['nav_pitch','float'], ['alt_error','float'], ['aspd_error','float'], ['xtrack_error','float'], ['nav_bearing','int16'], ['target_bearing','int16'], ['wp_dist','uint16'], ['setpoint_flags','uint8'], ['speed_type','uint8'], ['nav_heading','uint16'], ['nav_alt','float'], ['nav_speed','float'], ['nav_course','uint16'], ['speed_error','float']]], // len 44 (common.xml)
  [65, 'RC_CHANNELS', 118, 42, [['time_boot_ms','uint32'], ['chan1_raw','uint16'], ['chan2_raw','uint16'], ['chan3_raw','uint16'], ['chan4_raw','uint16'], ['chan5_raw','uint16'], ['chan6_raw','uint16'], ['chan7_raw','uint16'], ['chan8_raw','uint16'], ['chan9_raw','uint16'], ['chan10_raw','uint16'], ['chan11_raw','uint16'], ['chan12_raw','uint16'], ['chan13_raw','uint16'], ['chan14_raw','uint16'], ['chan15_raw','uint16'], ['chan16_raw','uint16'], ['chan17_raw','uint16'], ['chan18_raw','uint16'], ['chancount','uint8'], ['rssi','uint8']]], // len 42 (common.xml)
  [66, 'REQUEST_DATA_STREAM', 148, 6, [['req_message_rate','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['req_stream_id','uint8'], ['start_stop','uint8']]], // len 6 (common.xml)
  [69, 'MANUAL_CONTROL', 243, 11, [['x','int16'], ['y','int16'], ['z','int16'], ['r','int16'], ['buttons','uint16'], ['target','uint8'], ['buttons2','uint16'], ['enabled_extensions','uint8'], ['s','int16'], ['t','int16'], ['aux1','int16'], ['aux2','int16'], ['aux3','int16'], ['aux4','int16'], ['aux5','int16'], ['aux6','int16']]], // len 30 (common.xml)
  [70, 'RC_CHANNELS_OVERRIDE', 124, 18, [['chan1_raw','uint16'], ['chan2_raw','uint16'], ['chan3_raw','uint16'], ['chan4_raw','uint16'], ['chan5_raw','uint16'], ['chan6_raw','uint16'], ['chan7_raw','uint16'], ['chan8_raw','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['chan9_raw','uint16'], ['chan10_raw','uint16'], ['chan11_raw','uint16'], ['chan12_raw','uint16'], ['chan13_raw','uint16'], ['chan14_raw','uint16'], ['chan15_raw','uint16'], ['chan16_raw','uint16'], ['chan17_raw','uint16'], ['chan18_raw','uint16']]], // len 38 (common.xml)
  [73, 'MISSION_ITEM_INT', 38, 37, [['param1','float'], ['param2','float'], ['param3','float'], ['param4','float'], ['x','int32'], ['y','int32'], ['z','float'], ['seq','uint16'], ['command','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['frame','uint8'], ['current','uint8'], ['autocontinue','uint8'], ['mission_type','uint8']]], // len 38 (common.xml)
  [74, 'VFR_HUD', 20, 20, [['airspeed','float'], ['groundspeed','float'], ['alt','float'], ['climb','float'], ['heading','int16'], ['throttle','uint16']]], // len 20 (common.xml)
  [75, 'COMMAND_INT', 158, 35, [['param1','float'], ['param2','float'], ['param3','float'], ['param4','float'], ['x','int32'], ['y','int32'], ['z','float'], ['command','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['frame','uint8'], ['current','uint8'], ['autocontinue','uint8']]], // len 35 (common.xml)
  [76, 'COMMAND_LONG', 152, 33, [['param1','float'], ['param2','float'], ['param3','float'], ['param4','float'], ['param5','float'], ['param6','float'], ['param7','float'], ['command','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['confirmation','uint8']]], // len 33 (common.xml)
  [77, 'COMMAND_ACK', 143, 3, [['command','uint16'], ['result','uint8'], ['progress','uint8'], ['result_param2','int32'], ['target_system','uint8'], ['target_component','uint8']]], // len 10 (common.xml)
  [80, 'COMMAND_CANCEL', 14, 4, [['command','uint16'], ['target_system','uint8'], ['target_component','uint8']]], // len 4 (common.xml)
  [84, 'SET_POSITION_TARGET_LOCAL_NED', 143, 53, [['time_boot_ms','uint32'], ['x','float'], ['y','float'], ['z','float'], ['vx','float'], ['vy','float'], ['vz','float'], ['afx','float'], ['afy','float'], ['afz','float'], ['yaw','float'], ['yaw_rate','float'], ['type_mask','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['coordinate_frame','uint8']]], // len 53 (common.xml)
  [85, 'POSITION_TARGET_LOCAL_NED', 140, 51, [['time_boot_ms','uint32'], ['x','float'], ['y','float'], ['z','float'], ['vx','float'], ['vy','float'], ['vz','float'], ['afx','float'], ['afy','float'], ['afz','float'], ['yaw','float'], ['yaw_rate','float'], ['type_mask','uint16'], ['coordinate_frame','uint8']]], // len 51 (common.xml)
  [86, 'SET_POSITION_TARGET_GLOBAL_INT', 5, 53, [['time_boot_ms','uint32'], ['lat_int','int32'], ['lon_int','int32'], ['alt','float'], ['vx','float'], ['vy','float'], ['vz','float'], ['afx','float'], ['afy','float'], ['afz','float'], ['yaw','float'], ['yaw_rate','float'], ['type_mask','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['coordinate_frame','uint8']]], // len 53 (common.xml)
  [87, 'POSITION_TARGET_GLOBAL_INT', 150, 51, [['time_boot_ms','uint32'], ['lat_int','int32'], ['lon_int','int32'], ['alt','float'], ['vx','float'], ['vy','float'], ['vz','float'], ['afx','float'], ['afy','float'], ['afz','float'], ['yaw','float'], ['yaw_rate','float'], ['type_mask','uint16'], ['coordinate_frame','uint8']]], // len 51 (common.xml)
  [105, 'HIGHRES_IMU', 93, 62, [['time_usec','uint64'], ['xacc','float'], ['yacc','float'], ['zacc','float'], ['xgyro','float'], ['ygyro','float'], ['zgyro','float'], ['xmag','float'], ['ymag','float'], ['zmag','float'], ['abs_pressure','float'], ['diff_pressure','float'], ['pressure_alt','float'], ['temperature','float'], ['fields_updated','uint16'], ['id','uint8']]], // len 63 (common.xml)
  [110, 'FILE_TRANSFER_PROTOCOL', 84, 254, [['target_network','uint8'], ['target_system','uint8'], ['target_component','uint8'], ['payload','uint8[251]']]], // len 254 (common.xml)
  [111, 'TIMESYNC', 34, 16, [['tc1','int64'], ['ts1','int64'], ['target_system','uint8'], ['target_component','uint8']]], // len 18 (common.xml)
  [116, 'SCALED_IMU2', 76, 22, [['time_boot_ms','uint32'], ['xacc','int16'], ['yacc','int16'], ['zacc','int16'], ['xgyro','int16'], ['ygyro','int16'], ['zgyro','int16'], ['xmag','int16'], ['ymag','int16'], ['zmag','int16'], ['temperature','int16']]], // len 24 (common.xml)
  [117, 'LOG_REQUEST_LIST', 128, 6, [['start','uint16'], ['end','uint16'], ['target_system','uint8'], ['target_component','uint8']]], // len 6 (common.xml)
  [118, 'LOG_ENTRY', 56, 14, [['time_utc','uint32'], ['size','uint32'], ['id','uint16'], ['num_logs','uint16'], ['last_log_num','uint16']]], // len 14 (common.xml)
  [119, 'LOG_REQUEST_DATA', 116, 12, [['ofs','uint32'], ['count','uint32'], ['id','uint16'], ['target_system','uint8'], ['target_component','uint8']]], // len 12 (common.xml)
  [120, 'LOG_DATA', 134, 97, [['ofs','uint32'], ['id','uint16'], ['count','uint8'], ['data','uint8[90]']]], // len 97 (common.xml)
  [121, 'LOG_ERASE', 237, 2, [['target_system','uint8'], ['target_component','uint8']]], // len 2 (common.xml)
  [122, 'LOG_REQUEST_END', 203, 2, [['target_system','uint8'], ['target_component','uint8']]], // len 2 (common.xml)
  [124, 'GPS2_RAW', 87, 35, [['time_usec','uint64'], ['lat','int32'], ['lon','int32'], ['alt','int32'], ['dgps_age','uint32'], ['eph','uint16'], ['epv','uint16'], ['vel','uint16'], ['cog','uint16'], ['fix_type','uint8'], ['satellites_visible','uint8'], ['dgps_numch','uint8'], ['yaw','uint16'], ['alt_ellipsoid','int32'], ['h_acc','uint32'], ['v_acc','uint32'], ['vel_acc','uint32'], ['hdg_acc','uint32']]], // len 57 (common.xml)
  [125, 'POWER_STATUS', 203, 6, [['Vcc','uint16'], ['Vservo','uint16'], ['flags','uint16']]], // len 6 (common.xml)
  [126, 'SERIAL_CONTROL', 220, 79, [['baudrate','uint32'], ['timeout','uint16'], ['device','uint8'], ['flags','uint8'], ['count','uint8'], ['data','uint8[70]'], ['target_system','uint8'], ['target_component','uint8']]], // len 81 (common.xml)
  [127, 'GPS_RTK', 25, 35, [['time_last_baseline_ms','uint32'], ['tow','uint32'], ['baseline_a_mm','int32'], ['baseline_b_mm','int32'], ['baseline_c_mm','int32'], ['accuracy','uint32'], ['iar_num_hypotheses','int32'], ['wn','uint16'], ['rtk_receiver_id','uint8'], ['rtk_health','uint8'], ['rtk_rate','uint8'], ['nsats','uint8'], ['baseline_coords_type','uint8']]], // len 35 (common.xml)
  [128, 'GPS2_RTK', 226, 35, [['time_last_baseline_ms','uint32'], ['tow','uint32'], ['baseline_a_mm','int32'], ['baseline_b_mm','int32'], ['baseline_c_mm','int32'], ['accuracy','uint32'], ['iar_num_hypotheses','int32'], ['wn','uint16'], ['rtk_receiver_id','uint8'], ['rtk_health','uint8'], ['rtk_rate','uint8'], ['nsats','uint8'], ['baseline_coords_type','uint8']]], // len 35 (common.xml)
  [129, 'SCALED_IMU3', 46, 22, [['time_boot_ms','uint32'], ['xacc','int16'], ['yacc','int16'], ['zacc','int16'], ['xgyro','int16'], ['ygyro','int16'], ['zgyro','int16'], ['xmag','int16'], ['ymag','int16'], ['zmag','int16'], ['temperature','int16']]], // len 24 (common.xml)
  [132, 'DISTANCE_SENSOR', 85, 14, [['time_boot_ms','uint32'], ['min_distance','uint16'], ['max_distance','uint16'], ['current_distance','uint16'], ['type','uint8'], ['id','uint8'], ['orientation','uint8'], ['covariance','uint8'], ['horizontal_fov','float'], ['vertical_fov','float'], ['quaternion','float[4]'], ['signal_quality','uint8']]], // len 39 (common.xml)
  [133, 'TERRAIN_REQUEST', 6, 18, [['mask','uint64'], ['lat','int32'], ['lon','int32'], ['grid_spacing','uint16']]], // len 18 (common.xml)
  [134, 'TERRAIN_DATA', 229, 43, [['lat','int32'], ['lon','int32'], ['grid_spacing','uint16'], ['data','int16[16]'], ['gridbit','uint8']]], // len 43 (common.xml)
  [135, 'TERRAIN_CHECK', 203, 8, [['lat','int32'], ['lon','int32']]], // len 8 (common.xml)
  [136, 'TERRAIN_REPORT', 1, 22, [['lat','int32'], ['lon','int32'], ['terrain_height','float'], ['current_height','float'], ['spacing','uint16'], ['pending','uint16'], ['loaded','uint16']]], // len 22 (common.xml)
  [137, 'SCALED_PRESSURE2', 195, 14, [['time_boot_ms','uint32'], ['press_abs','float'], ['press_diff','float'], ['temperature','int16'], ['temperature_press_diff','int16']]], // len 16 (common.xml)
  [141, 'ALTITUDE', 47, 32, [['time_usec','uint64'], ['altitude_monotonic','float'], ['altitude_amsl','float'], ['altitude_local','float'], ['altitude_relative','float'], ['altitude_terrain','float'], ['bottom_clearance','float']]], // len 32 (common.xml)
  [143, 'SCALED_PRESSURE3', 131, 14, [['time_boot_ms','uint32'], ['press_abs','float'], ['press_diff','float'], ['temperature','int16'], ['temperature_press_diff','int16']]], // len 16 (common.xml)
  [147, 'BATTERY_STATUS', 154, 36, [['current_consumed','int32'], ['energy_consumed','int32'], ['temperature','int16'], ['voltages','uint16[10]'], ['current_battery','int16'], ['id','uint8'], ['battery_function','uint8'], ['type','uint8'], ['battery_remaining','int8'], ['time_remaining','int32'], ['charge_state','uint8'], ['voltages_ext','uint16[4]'], ['mode','uint8'], ['fault_bitmask','uint32']]], // len 54 (common.xml)
  [148, 'AUTOPILOT_VERSION', 178, 60, [['capabilities','uint64'], ['uid','uint64'], ['flight_sw_version','uint32'], ['middleware_sw_version','uint32'], ['os_sw_version','uint32'], ['board_version','uint32'], ['vendor_id','uint16'], ['product_id','uint16'], ['flight_custom_version','uint8[8]'], ['middleware_custom_version','uint8[8]'], ['os_custom_version','uint8[8]'], ['uid2','uint8[18]']]], // len 78 (standard.xml)
  [162, 'FENCE_STATUS', 189, 8, [['breach_time','uint32'], ['breach_count','uint16'], ['breach_status','uint8'], ['breach_type','uint8'], ['breach_mitigation','uint8']]], // len 9 (common.xml)
  [168, 'WIND', 1, 12, [['direction','float'], ['speed','float'], ['speed_z','float']]], // len 12 (ardupilotmega.xml)
  [173, 'RANGEFINDER', 83, 8, [['distance','float'], ['voltage','float']]], // len 8 (ardupilotmega.xml)
  [175, 'RALLY_POINT', 138, 19, [['lat','int32'], ['lng','int32'], ['alt','int16'], ['break_alt','int16'], ['land_dir','uint16'], ['target_system','uint8'], ['target_component','uint8'], ['idx','uint8'], ['count','uint8'], ['flags','uint8']]], // len 19 (ardupilotmega.xml)
  [178, 'AHRS2', 47, 24, [['roll','float'], ['pitch','float'], ['yaw','float'], ['altitude','float'], ['lat','int32'], ['lng','int32']]], // len 24 (ardupilotmega.xml)
  [191, 'MAG_CAL_PROGRESS', 92, 27, [['direction_x','float'], ['direction_y','float'], ['direction_z','float'], ['compass_id','uint8'], ['cal_mask','uint8'], ['cal_status','uint8'], ['attempt','uint8'], ['completion_pct','uint8'], ['completion_mask','uint8[10]']]], // len 27 (ardupilotmega.xml)
  [192, 'MAG_CAL_REPORT', 36, 44, [['fitness','float'], ['ofs_x','float'], ['ofs_y','float'], ['ofs_z','float'], ['diag_x','float'], ['diag_y','float'], ['diag_z','float'], ['offdiag_x','float'], ['offdiag_y','float'], ['offdiag_z','float'], ['compass_id','uint8'], ['cal_mask','uint8'], ['cal_status','uint8'], ['autosaved','uint8'], ['orientation_confidence','float'], ['old_orientation','uint8'], ['new_orientation','uint8'], ['scale_factor','float']]], // len 54 (common.xml)
  [193, 'EKF_STATUS_REPORT', 71, 22, [['velocity_variance','float'], ['pos_horiz_variance','float'], ['pos_vert_variance','float'], ['compass_variance','float'], ['terrain_alt_variance','float'], ['flags','uint16'], ['airspeed_variance','float']]], // len 26 (ardupilotmega.xml)
  [230, 'ESTIMATOR_STATUS', 163, 42, [['time_usec','uint64'], ['vel_ratio','float'], ['pos_horiz_ratio','float'], ['pos_vert_ratio','float'], ['mag_ratio','float'], ['hagl_ratio','float'], ['tas_ratio','float'], ['pos_horiz_accuracy','float'], ['pos_vert_accuracy','float'], ['flags','uint16']]], // len 42 (common.xml)
  [241, 'VIBRATION', 90, 32, [['time_usec','uint64'], ['vibration_x','float'], ['vibration_y','float'], ['vibration_z','float'], ['clipping_0','uint32'], ['clipping_1','uint32'], ['clipping_2','uint32']]], // len 32 (common.xml)
  [242, 'HOME_POSITION', 104, 52, [['latitude','int32'], ['longitude','int32'], ['altitude','int32'], ['x','float'], ['y','float'], ['z','float'], ['q','float[4]'], ['approach_x','float'], ['approach_y','float'], ['approach_z','float'], ['time_usec','uint64']]], // len 60 (common.xml)
  [245, 'EXTENDED_SYS_STATE', 130, 2, [['vtol_state','uint8'], ['landed_state','uint8']]], // len 2 (common.xml)
  [246, 'ADSB_VEHICLE', 184, 38, [['ICAO_address','uint32'], ['lat','int32'], ['lon','int32'], ['altitude','int32'], ['heading','uint16'], ['hor_velocity','uint16'], ['ver_velocity','int16'], ['flags','uint16'], ['squawk','uint16'], ['altitude_type','uint8'], ['callsign','char[9]'], ['emitter_type','uint8'], ['tslc','uint8']]], // len 38 (common.xml)
  [251, 'NAMED_VALUE_FLOAT', 170, 18, [['time_boot_ms','uint32'], ['value','float'], ['name','char[10]']]], // len 18 (common.xml)
  [252, 'NAMED_VALUE_INT', 44, 18, [['time_boot_ms','uint32'], ['value','int32'], ['name','char[10]']]], // len 18 (common.xml)
  [253, 'STATUSTEXT', 83, 51, [['severity','uint8'], ['text','char[50]'], ['id','uint16'], ['chunk_seq','uint8']]], // len 54 (common.xml)
  [254, 'DEBUG', 46, 9, [['time_boot_ms','uint32'], ['value','float'], ['ind','uint8']]], // len 9 (common.xml)
  [259, 'CAMERA_INFORMATION', 92, 235, [['time_boot_ms','uint32'], ['firmware_version','uint32'], ['focal_length','float'], ['sensor_size_h','float'], ['sensor_size_v','float'], ['flags','uint32'], ['resolution_h','uint16'], ['resolution_v','uint16'], ['cam_definition_version','uint16'], ['vendor_name','uint8[32]'], ['model_name','uint8[32]'], ['lens_id','uint8'], ['cam_definition_uri','char[140]'], ['gimbal_device_id','uint8'], ['camera_device_id','uint8']]], // len 237 (common.xml)
  [260, 'CAMERA_SETTINGS', 146, 5, [['time_boot_ms','uint32'], ['mode_id','uint8'], ['zoomLevel','float'], ['focusLevel','float'], ['camera_device_id','uint8']]], // len 14 (common.xml)
  [263, 'CAMERA_IMAGE_CAPTURED', 133, 255, [['time_utc','uint64'], ['time_boot_ms','uint32'], ['lat','int32'], ['lon','int32'], ['alt','int32'], ['relative_alt','int32'], ['q','float[4]'], ['image_index','int32'], ['camera_id','uint8'], ['capture_result','int8'], ['file_url','char[205]']]], // len 255 (common.xml)
  [269, 'VIDEO_STREAM_INFORMATION', 109, 213, [['framerate','float'], ['bitrate','uint32'], ['flags','uint16'], ['resolution_h','uint16'], ['resolution_v','uint16'], ['rotation','uint16'], ['hfov','uint16'], ['stream_id','uint8'], ['count','uint8'], ['type','uint8'], ['name','char[32]'], ['uri','char[160]'], ['encoding','uint8'], ['camera_device_id','uint8'], ['vfov','uint16']]], // len 217 (common.xml)
  [270, 'VIDEO_STREAM_STATUS', 59, 19, [['framerate','float'], ['bitrate','uint32'], ['flags','uint16'], ['resolution_h','uint16'], ['resolution_v','uint16'], ['rotation','uint16'], ['hfov','uint16'], ['stream_id','uint8'], ['camera_device_id','uint8'], ['vfov','uint16']]], // len 22 (common.xml)
  [330, 'OBSTACLE_DISTANCE', 23, 158, [['time_usec','uint64'], ['distances','uint16[72]'], ['min_distance','uint16'], ['max_distance','uint16'], ['sensor_type','uint8'], ['increment','uint8'], ['increment_f','float'], ['angle_offset','float'], ['frame','uint8']]], // len 167 (common.xml)
  [331, 'ODOMETRY', 91, 230, [['time_usec','uint64'], ['x','float'], ['y','float'], ['z','float'], ['q','float[4]'], ['vx','float'], ['vy','float'], ['vz','float'], ['rollspeed','float'], ['pitchspeed','float'], ['yawspeed','float'], ['pose_covariance','float[21]'], ['velocity_covariance','float[21]'], ['frame_id','uint8'], ['child_frame_id','uint8'], ['reset_counter','uint8'], ['estimator_type','uint8'], ['quality','int8']]], // len 233 (common.xml)
];

function fieldLength(type: string): number {
  const m = /^(\w+)(?:\[(\d+)\])?$/.exec(type);
  if (!m) return 1;
  const size = ({ uint64: 8, int64: 8, double: 8, uint32: 4, int32: 4, float: 4,
    uint16: 2, int16: 2, uint8: 1, int8: 1, char: 1 } as Record<string, number>)[m[1]] ?? 1;
  return size * (m[2] ? Number(m[2]) : 1);
}

export const MESSAGE_DEFS: ReadonlyMap<number, MavMessageDef> = new Map(
  RAW.map(([id, name, crcExtra, baseLength, fields]) => {
    const defs = fields.map(([fname, type]) => ({ name: fname, type }));
    return [id, { id, name, crcExtra, fields: defs, baseLength,
      length: defs.reduce((a, f) => a + fieldLength(f.type), 0) }] as const;
  }),
);
export const MESSAGE_IDS: Readonly<Record<string, number>> = Object.fromEntries(
  [...MESSAGE_DEFS.values()].map((d) => [d.name, d.id]),
);

