(function (root) {
  "use strict";

  const STORAGE_KEY = "parttime_pay_checker_v1";

  function parseTimeToMinutes(timeStr) {
    if (!timeStr || typeof timeStr !== "string" || !timeStr.includes(":")) {
      return 0;
    }
    const parts = timeStr.split(":");
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (!Number.isFinite(h) || !Number.isFinite(m)) {
      return 0;
    }
    return h * 60 + m;
  }

  function splitNightMinutes(startTimeStr, endTimeStr) {
    const startMin = parseTimeToMinutes(startTimeStr);
    let endMin = parseTimeToMinutes(endTimeStr);
    if (endMin <= startMin) {
      endMin += 1440;
    }
    const totalRawMin = Math.max(0, endMin - startMin);
    const nightWindows = [
      [0, 300],
      [1320, 1740],
      [2760, 3180]
    ];
    let nightRawMin = 0;
    for (let i = 0; i < nightWindows.length; i += 1) {
      const wStart = nightWindows[i][0];
      const wEnd = nightWindows[i][1];
      const overlap = Math.min(endMin, wEnd) - Math.max(startMin, wStart);
      if (overlap > 0) {
        nightRawMin += overlap;
      }
    }
    const normalRawMin = Math.max(0, totalRawMin - nightRawMin);
    return {
      totalRawMin: totalRawMin,
      normalRawMin: normalRawMin,
      nightRawMin: nightRawMin
    };
  }

  function computeAutoBreakMinutes(totalRawMin) {
    if (totalRawMin > 480) {
      return 60;
    }
    if (totalRawMin > 360) {
      return 45;
    }
    return 0;
  }

  function deductBreak(normalRawMin, nightRawMin, breakMin, breakOrder) {
    const totalRaw = normalRawMin + nightRawMin;
    const clampedBreak = Math.max(0, Math.min(totalRaw, Number(breakMin) || 0));
    if (totalRaw === 0) {
      return { normalAfterBreak: 0, nightAfterBreak: 0, appliedBreakMin: 0 };
    }

    if (breakOrder === "proportional") {
      let nightBreak = Math.round(clampedBreak * (nightRawMin / totalRaw));
      nightBreak = Math.max(0, Math.min(nightRawMin, nightBreak));
      let normalBreak = clampedBreak - nightBreak;
      if (normalBreak > normalRawMin) {
        const overflow = normalBreak - normalRawMin;
        normalBreak = normalRawMin;
        nightBreak = Math.min(nightRawMin, nightBreak + overflow);
      }
      return {
        normalAfterBreak: normalRawMin - normalBreak,
        nightAfterBreak: nightRawMin - nightBreak,
        appliedBreakMin: clampedBreak
      };
    }

    const normalAfter = Math.max(0, normalRawMin - clampedBreak);
    const remBreak = Math.max(0, clampedBreak - normalRawMin);
    const nightAfter = Math.max(0, nightRawMin - remBreak);
    return {
      normalAfterBreak: normalAfter,
      nightAfterBreak: nightAfter,
      appliedBreakMin: clampedBreak
    };
  }

  function applyRounding(minutes, unit, mode) {
    const u = Number(unit) || 1;
    if (u <= 1) {
      return Math.max(0, Math.round(minutes));
    }
    if (mode === "up") {
      return Math.ceil(minutes / u) * u;
    }
    return Math.floor(minutes / u) * u;
  }

  function calculateShiftPay(shift, employer, breakOrder) {
    const emp = employer || {};
    const baseWage = Math.max(0, Number(emp.baseWage) || 0);
    const nightRate = Math.max(0, Number(emp.nightRate) || 0);
    const roundingUnit = Number(emp.roundingUnit) || 1;
    const roundingMode = emp.roundingMode === "up" ? "up" : "down";
    const breakRule = emp.breakRule === "manual" ? "manual" : "auto";
    const transport = Math.max(0, Number(shift.transport) || 0);

    const split = splitNightMinutes(shift.startTime, shift.endTime);
    const breakMin =
      breakRule === "auto"
        ? computeAutoBreakMinutes(split.totalRawMin)
        : Math.max(0, Number(shift.breakMinutes) || 0);

    const deducted = deductBreak(
      split.normalRawMin,
      split.nightRawMin,
      breakMin,
      breakOrder || "normal_first"
    );

    const normalMin = applyRounding(deducted.normalAfterBreak, roundingUnit, roundingMode);
    const nightMin = applyRounding(deducted.nightAfterBreak, roundingUnit, roundingMode);
    const workedMin = normalMin + nightMin;

    const basePay = Math.round((workedMin / 60) * baseWage);
    const nightPremium = Math.round((nightMin / 60) * baseWage * (nightRate / 100));
    const grossPay = basePay + nightPremium;
    const totalWithTransport = grossPay + transport;

    const exactWorkedMin = deducted.normalAfterBreak + deducted.nightAfterBreak;
    const exactBasePay = Math.round((exactWorkedMin / 60) * baseWage);
    const exactNightPremium = Math.round(
      (deducted.nightAfterBreak / 60) * baseWage * (nightRate / 100)
    );
    const exactGrossPay = exactBasePay + exactNightPremium;
    const roundingDiff = grossPay - exactGrossPay;

    const altOrder = (breakOrder || "normal_first") === "normal_first" ? "proportional" : "normal_first";
    const altDeducted = deductBreak(split.normalRawMin, split.nightRawMin, breakMin, altOrder);
    const altNormalMin = applyRounding(altDeducted.normalAfterBreak, roundingUnit, roundingMode);
    const altNightMin = applyRounding(altDeducted.nightAfterBreak, roundingUnit, roundingMode);
    const altGrossPay =
      Math.round(((altNormalMin + altNightMin) / 60) * baseWage) +
      Math.round((altNightMin / 60) * baseWage * (nightRate / 100));
    const breakOrderDiff = grossPay - altGrossPay;

    return {
      totalRawMin: split.totalRawMin,
      appliedBreakMin: deducted.appliedBreakMin,
      normalMin: normalMin,
      nightMin: nightMin,
      workedMin: workedMin,
      basePay: basePay,
      nightPremium: nightPremium,
      grossPay: grossPay,
      transport: transport,
      totalWithTransport: totalWithTransport,
      roundingDiff: roundingDiff,
      breakOrderDiff: breakOrderDiff
    };
  }

  function isDateInPayCycle(dateStr, targetMonth, cutoffDay) {
    if (!targetMonth || !dateStr) {
      return true;
    }
    const ym = targetMonth.split("-");
    if (ym.length !== 2) {
      return true;
    }
    const year = Number(ym[0]);
    const month = Number(ym[1]);
    const cutoff = Math.max(1, Math.min(31, Number(cutoffDay) || 31));
    const lastDayOfTarget = new Date(year, month, 0).getDate();

    let startDateStr;
    let endDateStr;
    if (cutoff >= lastDayOfTarget) {
      startDateStr = String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-01";
      endDateStr =
        String(year).padStart(4, "0") +
        "-" +
        String(month).padStart(2, "0") +
        "-" +
        String(lastDayOfTarget).padStart(2, "0");
    } else {
      const prevYear = month === 1 ? year - 1 : year;
      const prevMonth = month === 1 ? 12 : month - 1;
      const lastDayPrev = new Date(prevYear, prevMonth, 0).getDate();
      const startDay = Math.min(lastDayPrev, cutoff + 1);
      startDateStr =
        String(prevYear).padStart(4, "0") +
        "-" +
        String(prevMonth).padStart(2, "0") +
        "-" +
        String(startDay).padStart(2, "0");
      endDateStr =
        String(year).padStart(4, "0") +
        "-" +
        String(month).padStart(2, "0") +
        "-" +
        String(cutoff).padStart(2, "0");
    }

    return dateStr >= startDateStr && dateStr <= endDateStr;
  }

  function getWallDefinitions(ageBand) {
    const healthLimit = ageBand === "19-22" ? 1500000 : 1300000;
    const healthLabel = ageBand === "19-22" ? "150万円・19〜22歳（交通費込み）" : "130万円（交通費込み）";
    return [
      { id: "resident_tax", name: "住民税の壁", limit: 1190000, baseType: "tax", note: "119万円（交通費除く）" },
      { id: "tax_dependent", name: "税扶養の壁", limit: 1360000, baseType: "tax", note: "136万円（交通費除く）" },
      { id: "health_insurance", name: "健康保険の壁", limit: healthLimit, baseType: "social", note: healthLabel },
      { id: "special_relative", name: "特定親族特別控除の壁", limit: 1590000, baseType: "tax", note: "159万円（交通費除く）" },
      { id: "income_tax", name: "所得税の壁", limit: 1780000, baseType: "tax", note: "178万円（交通費除く）" }
    ];
  }

  function calculateWalls(input) {
    const ytdPay = Math.max(0, Number(input.ytdPay) || 0);
    const ytdTransport = Math.max(0, Number(input.ytdTransport) || 0);
    const employers = Array.isArray(input.employers) ? input.employers : [];
    const shifts = Array.isArray(input.shifts) ? input.shifts : [];
    const breakOrder = input.breakOrder || "normal_first";

    let shiftGrossTotal = 0;
    let shiftTransportTotal = 0;
    for (let i = 0; i < shifts.length; i += 1) {
      const s = shifts[i];
      const emp = employers[s.employerIndex] || employers[0];
      const res = calculateShiftPay(s, emp, breakOrder);
      shiftGrossTotal += res.grossPay;
      shiftTransportTotal += res.transport;
    }

    const taxTotal = ytdPay + shiftGrossTotal;
    const socialTotal = ytdPay + ytdTransport + shiftGrossTotal + shiftTransportTotal;
    const referenceWage = employers.length > 0 ? Math.max(0, Number(employers[0].baseWage) || 0) : 1100;

    const defs = getWallDefinitions(input.ageBand);
    const walls = defs.map(function (def) {
      const current = def.baseType === "social" ? socialTotal : taxTotal;
      const remaining = Math.max(0, def.limit - current);
      const exceeded = Math.max(0, current - def.limit);
      const ratio = def.limit > 0 ? current / def.limit : 0;
      let status = "green";
      if (ratio >= 0.9) {
        status = "red";
      } else if (ratio >= 0.75) {
        status = "yellow";
      }
      const remainingHours = referenceWage > 0 ? Math.floor((remaining / referenceWage) * 10) / 10 : 0;
      return {
        id: def.id,
        name: def.name,
        note: def.note,
        limit: def.limit,
        baseType: def.baseType,
        current: current,
        remaining: remaining,
        exceeded: exceeded,
        ratio: ratio,
        status: status,
        remainingHours: remainingHours
      };
    });

    let nearestWall = walls[0];
    for (let j = 1; j < walls.length; j += 1) {
      if (walls[j].remaining < nearestWall.remaining) {
        nearestWall = walls[j];
      }
    }

    return {
      taxTotal: taxTotal,
      socialTotal: socialTotal,
      referenceWage: referenceWage,
      walls: walls,
      nearestWall: nearestWall
    };
  }

  function currentMonthString() {
    const now = new Date();
    return String(now.getFullYear()) + "-" + String(now.getMonth() + 1).padStart(2, "0");
  }

  function todayDateString() {
    const now = new Date();
    return (
      String(now.getFullYear()) +
      "-" +
      String(now.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(now.getDate()).padStart(2, "0")
    );
  }

  function createDefaultState() {
    return {
      ageBand: "19-22",
      daytimeStudent: true,
      ytdPay: 650000,
      ytdTransport: 36000,
      breakOrder: "normal_first",
      targetMonth: currentMonthString(),
      employers: [
        {
          name: "勤務先1（飲食店など）",
          baseWage: 1200,
          nightRate: 25,
          roundingUnit: 15,
          roundingMode: "down",
          cutoffDay: 31,
          breakRule: "auto"
        }
      ],
      shifts: [
        {
          employerIndex: 0,
          date: todayDateString(),
          startTime: "18:00",
          endTime: "23:30",
          breakMinutes: 0,
          transport: 500
        }
      ]
    };
  }

  function formatYen(amount) {
    return Math.round(amount).toLocaleString("ja-JP") + "円";
  }

  function formatMinutes(min) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return h + "時間" + m + "分";
  }

  function initBrowserApp() {
    const ageBandEl = document.getElementById("age-band");
    const daytimeStudentEl = document.getElementById("daytime-student");
    const ytdPayEl = document.getElementById("ytd-pay");
    const ytdTransportEl = document.getElementById("ytd-transport");
    const breakOrderEl = document.getElementById("break-order");
    const targetMonthEl = document.getElementById("target-month");
    const employersListEl = document.getElementById("employers-list");
    const shiftsListEl = document.getElementById("shifts-list");
    const addEmployerBtn = document.getElementById("add-employer-btn");
    const addShiftBtn = document.getElementById("add-shift-btn");
    const resetAllBtn = document.getElementById("reset-all-btn");
    const copySummaryBtn = document.getElementById("copy-summary-btn");
    const exportCsvBtn = document.getElementById("export-csv-btn");
    const feedbackEl = document.getElementById("action-feedback");

    const miniMonthPayEl = document.getElementById("mini-month-pay");
    const miniNearestWallEl = document.getElementById("mini-nearest-wall");
    const sumTotalWithTransportEl = document.getElementById("sum-total-with-transport");
    const sumGrossPayEl = document.getElementById("sum-gross-pay");
    const sumPayBreakdownEl = document.getElementById("sum-pay-breakdown");
    const sumShiftTransportEl = document.getElementById("sum-shift-transport");
    const checkpointListEl = document.getElementById("checkpoint-list");
    const wallsListEl = document.getElementById("walls-list");

    let feedbackTimer = null;

    function loadState() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) {
          return createDefaultState();
        }
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.employers) || parsed.employers.length === 0) {
          return createDefaultState();
        }
        return parsed;
      } catch (_err) {
        return createDefaultState();
      }
    }

    let state = loadState();

    function saveState() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      } catch (_err) {
        // Ignore storage quota errors
      }
    }

    function showFeedback(msg) {
      if (!feedbackEl) {
        return;
      }
      if (feedbackTimer !== null) {
        clearTimeout(feedbackTimer);
      }
      feedbackEl.textContent = msg;
      feedbackTimer = setTimeout(function () {
        feedbackEl.textContent = "";
        feedbackTimer = null;
      }, 2500);
    }

    function syncProfileInputs() {
      ageBandEl.value = state.ageBand;
      daytimeStudentEl.checked = Boolean(state.daytimeStudent);
      ytdPayEl.value = String(state.ytdPay);
      ytdTransportEl.value = String(state.ytdTransport);
      breakOrderEl.value = state.breakOrder;
      targetMonthEl.value = state.targetMonth || currentMonthString();
    }

    function renderEmployers() {
      employersListEl.innerHTML = "";
      addEmployerBtn.disabled = state.employers.length >= 3;

      state.employers.forEach(function (emp, idx) {
        const card = document.createElement("div");
        card.className = "subcard";

        const header = document.createElement("div");
        header.className = "subcard-header";
        const title = document.createElement("span");
        title.className = "subcard-title";
        title.textContent = "勤務先 " + (idx + 1);
        header.appendChild(title);

        if (state.employers.length > 1) {
          const removeBtn = document.createElement("button");
          removeBtn.type = "button";
          removeBtn.className = "btn btn-danger-ghost btn-sm";
          removeBtn.textContent = "削除";
          removeBtn.addEventListener("click", function () {
            state.employers.splice(idx, 1);
            state.shifts = state.shifts.map(function (s) {
              return Object.assign({}, s, {
                employerIndex: s.employerIndex >= state.employers.length ? 0 : s.employerIndex
              });
            });
            saveAndRenderAll();
          });
          header.appendChild(removeBtn);
        }
        card.appendChild(header);

        const grid = document.createElement("div");
        grid.className = "form-grid";
        grid.innerHTML =
          '<div class="field"><label>勤務先名</label><input type="text" data-field="name"></div>' +
          '<div class="field"><label>基本時給（円）</label><input type="number" min="0" step="10" data-field="baseWage"></div>' +
          '<div class="field"><label>深夜割増率（22:00〜05:00・%）</label><input type="number" min="0" max="100" step="1" data-field="nightRate"></div>' +
          '<div class="field"><label>端数処理単位</label><select data-field="roundingUnit"><option value="1">1分単位</option><option value="15">15分単位</option><option value="30">30分単位</option></select></div>' +
          '<div class="field"><label>端数処理方法</label><select data-field="roundingMode"><option value="down">切り捨て</option><option value="up">切り上げ</option></select></div>' +
          '<div class="field"><label>締め日（1〜31日・31=末日）</label><input type="number" min="1" max="31" step="1" data-field="cutoffDay"></div>' +
          '<div class="field"><label>休憩ルール</label><select data-field="breakRule"><option value="auto">自動（6h超で45分・8h超で60分）</option><option value="manual">シフトごとに手動入力</option></select></div>';

        grid.querySelector('[data-field="name"]').value = emp.name;
        grid.querySelector('[data-field="baseWage"]').value = String(emp.baseWage);
        grid.querySelector('[data-field="nightRate"]').value = String(emp.nightRate);
        grid.querySelector('[data-field="roundingUnit"]').value = String(emp.roundingUnit);
        grid.querySelector('[data-field="roundingMode"]').value = emp.roundingMode;
        grid.querySelector('[data-field="cutoffDay"]').value = String(emp.cutoffDay);
        grid.querySelector('[data-field="breakRule"]').value = emp.breakRule;

        grid.addEventListener("input", function (ev) {
          const target = ev.target;
          const field = target.getAttribute("data-field");
          if (!field) {
            return;
          }
          if (field === "name" || field === "roundingMode" || field === "breakRule") {
            emp[field] = target.value;
          } else {
            emp[field] = Number(target.value) || 0;
          }
          saveState();
          renderCalculationsOnly();
          if (field === "breakRule") {
            renderShifts();
          }
        });

        card.appendChild(grid);
        employersListEl.appendChild(card);
      });
    }

    function renderShifts() {
      shiftsListEl.innerHTML = "";
      state.shifts.forEach(function (shift, idx) {
        const card = document.createElement("div");
        card.className = "subcard";

        const header = document.createElement("div");
        header.className = "subcard-header";
        const title = document.createElement("span");
        title.className = "subcard-title";
        title.textContent = "シフト #" + (idx + 1);
        header.appendChild(title);

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-danger-ghost btn-sm";
        removeBtn.textContent = "削除";
        removeBtn.addEventListener("click", function () {
          state.shifts.splice(idx, 1);
          saveAndRenderAll();
        });
        header.appendChild(removeBtn);
        card.appendChild(header);

        const grid = document.createElement("div");
        grid.className = "form-grid";

        let employerOptions = "";
        state.employers.forEach(function (emp, eIdx) {
          employerOptions += '<option value="' + eIdx + '">' + emp.name + "</option>";
        });

        const selectedEmp = state.employers[shift.employerIndex] || state.employers[0];
        const isAutoBreak = selectedEmp && selectedEmp.breakRule === "auto";

        grid.innerHTML =
          '<div class="field"><label>勤務先</label><select data-field="employerIndex">' + employerOptions + "</select></div>" +
          '<div class="field"><label>勤務日</label><input type="date" data-field="date"></div>' +
          '<div class="field"><label>開始時刻</label><input type="time" data-field="startTime"></div>' +
          '<div class="field"><label>終了時刻（翌日跨ぎ可）</label><input type="time" data-field="endTime"></div>' +
          '<div class="field"><label>休憩（分）' + (isAutoBreak ? "※自動適用中" : "") + '</label><input type="number" min="0" step="5" data-field="breakMinutes"' + (isAutoBreak ? " disabled" : "") + "></div>" +
          '<div class="field"><label>交通費（円）</label><input type="number" min="0" step="10" data-field="transport"></div>';

        grid.querySelector('[data-field="employerIndex"]').value = String(shift.employerIndex);
        grid.querySelector('[data-field="date"]').value = shift.date;
        grid.querySelector('[data-field="startTime"]').value = shift.startTime;
        grid.querySelector('[data-field="endTime"]').value = shift.endTime;
        grid.querySelector('[data-field="breakMinutes"]').value = String(shift.breakMinutes);
        grid.querySelector('[data-field="transport"]').value = String(shift.transport);

        const summaryLine = document.createElement("div");
        summaryLine.className = "shift-summary-line";
        summaryLine.setAttribute("data-shift-summary", String(idx));

        grid.addEventListener("input", function (ev) {
          const target = ev.target;
          const field = target.getAttribute("data-field");
          if (!field) {
            return;
          }
          if (field === "date" || field === "startTime" || field === "endTime") {
            shift[field] = target.value;
          } else {
            shift[field] = Number(target.value) || 0;
          }
          saveState();
          renderCalculationsOnly();
          if (field === "employerIndex") {
            renderShifts();
          }
        });

        card.appendChild(grid);
        card.appendChild(summaryLine);
        shiftsListEl.appendChild(card);
      });
    }

    function renderCalculationsOnly() {
      let monthGross = 0;
      let monthTransport = 0;
      let monthBase = 0;
      let monthNight = 0;
      let totalRoundingDiff = 0;
      let totalBreakOrderDiff = 0;
      let autoBreakCount = 0;

      state.shifts.forEach(function (shift, idx) {
        const emp = state.employers[shift.employerIndex] || state.employers[0];
        const calc = calculateShiftPay(shift, emp, state.breakOrder);
        const summaryEl = shiftsListEl.querySelector('[data-shift-summary="' + idx + '"]');
        if (summaryEl) {
          summaryEl.textContent =
            "実働 " +
            formatMinutes(calc.workedMin) +
            "（通常 " +
            formatMinutes(calc.normalMin) +
            " / 深夜 " +
            formatMinutes(calc.nightMin) +
            "・休憩 " +
            calc.appliedBreakMin +
            "分）｜給与 " +
            formatYen(calc.grossPay) +
            "＋交通費 " +
            formatYen(calc.transport);
        }

        if (isDateInPayCycle(shift.date, state.targetMonth, emp ? emp.cutoffDay : 31)) {
          monthGross += calc.grossPay;
          monthTransport += calc.transport;
          monthBase += calc.basePay;
          monthNight += calc.nightPremium;
          totalRoundingDiff += calc.roundingDiff;
          totalBreakOrderDiff += calc.breakOrderDiff;
          if (emp && emp.breakRule === "auto" && calc.appliedBreakMin > 0) {
            autoBreakCount += 1;
          }
        }
      });

      const monthTotalWithTransport = monthGross + monthTransport;
      sumTotalWithTransportEl.textContent = formatYen(monthTotalWithTransport);
      sumGrossPayEl.textContent = formatYen(monthGross);
      sumPayBreakdownEl.textContent = "基本 " + formatYen(monthBase) + " / 深夜 " + formatYen(monthNight);
      sumShiftTransportEl.textContent = formatYen(monthTransport);

      checkpointListEl.innerHTML = "";
      const checkpoints = [
        "端数処理（1分単位との差額）: " +
          (totalRoundingDiff === 0
            ? "差額なし（0円）"
            : (totalRoundingDiff > 0 ? "+" : "") + formatYen(totalRoundingDiff) + "（勤務先の端数ルールを確認）"),
        "休憩控除順の違いによる差額: " +
          (totalBreakOrderDiff === 0
            ? "差額なし（0円）"
            : (totalBreakOrderDiff > 0 ? "+" : "") + formatYen(totalBreakOrderDiff) + "（通常優先と按分で差が発生）"),
        "自動休憩の適用: " +
          (autoBreakCount > 0
            ? autoBreakCount + "件のシフトに自動休憩（6h超45分/8h超60分）を適用"
            : "自動休憩の適用シフトなし")
      ];
      checkpoints.forEach(function (text) {
        const li = document.createElement("li");
        li.textContent = text;
        checkpointListEl.appendChild(li);
      });

      const wallResult = calculateWalls(state);
      miniMonthPayEl.textContent = formatYen(monthTotalWithTransport);
      if (wallResult.nearestWall) {
        const nw = wallResult.nearestWall;
        miniNearestWallEl.textContent =
          nw.name +
          (nw.exceeded > 0
            ? "（" + formatYen(nw.exceeded) + "超過）"
            : "（あと" + formatYen(nw.remaining) + " / 約" + nw.remainingHours + "h）");
      }

      wallsListEl.innerHTML = "";
      wallResult.walls.forEach(function (w) {
        const item = document.createElement("div");
        item.className = "wall-item";
        const pct = Math.min(100, Math.round(w.ratio * 100));
        const badgeText = w.status === "red" ? "要注意" : w.status === "yellow" ? "接近中" : "余裕あり";
        const remainingText =
          w.exceeded > 0
            ? "上限を " + formatYen(w.exceeded) + " 超過"
            : "残り " + formatYen(w.remaining) + "（あと" + w.remainingHours + "時間働ける）";

        item.innerHTML =
          '<div class="wall-top">' +
          '<span class="wall-name">' + w.name + " <small>(" + w.note + ")</small></span>" +
          '<span class="wall-badge ' + w.status + '">' + badgeText + " (" + pct + "%)</span>" +
          "</div>" +
          '<div class="wall-bar-track"><div class="wall-bar-fill ' + w.status + '" style="width:' + pct + '%"></div></div>' +
          '<div class="wall-meta">' +
          "<span>現在累計: " + formatYen(w.current) + " / 上限 " + formatYen(w.limit) + "</span>" +
          '<span class="wall-remaining">' + remainingText + "</span>" +
          "</div>";
        wallsListEl.appendChild(item);
      });
    }

    function saveAndRenderAll() {
      saveState();
      syncProfileInputs();
      renderEmployers();
      renderShifts();
      renderCalculationsOnly();
    }

    function buildSummaryText() {
      const wallResult = calculateWalls(state);
      const lines = [
        "【学生バイト給与・年収の壁シミュレーション結果】",
        "対象月: " + (state.targetMonth || "全期間"),
        "支給見込（対象月・交通費込）: " + sumTotalWithTransportEl.textContent,
        "課税対象給与（対象月・交通費除）: " + sumGrossPayEl.textContent,
        "年収累計（交通費除く）: " + formatYen(wallResult.taxTotal),
        "年収累計（交通費込み）: " + formatYen(wallResult.socialTotal),
        "--- 壁までの残り ---"
      ];
      wallResult.walls.forEach(function (w) {
        lines.push(
          w.name +
            ": " +
            (w.exceeded > 0
              ? formatYen(w.exceeded) + "超過"
              : "あと" + formatYen(w.remaining) + "（あと" + w.remainingHours + "時間）")
        );
      });
      return lines.join("\n");
    }

    function buildCsvText() {
      const header = ["勤務日", "勤務先", "開始", "終了", "休憩(分)", "実働(分)", "深夜(分)", "基本給(円)", "深夜割増(円)", "交通費(円)", "支給合計(円)"];
      const rows = [header.join(",")];
      state.shifts.forEach(function (s) {
        const emp = state.employers[s.employerIndex] || state.employers[0];
        const c = calculateShiftPay(s, emp, state.breakOrder);
        const empName = (emp ? emp.name : "").replace(/"/g, '""');
        rows.push(
          [
            s.date,
            '"' + empName + '"',
            s.startTime,
            s.endTime,
            c.appliedBreakMin,
            c.workedMin,
            c.nightMin,
            c.basePay,
            c.nightPremium,
            c.transport,
            c.totalWithTransport
          ].join(",")
        );
      });
      return "\uFEFF" + rows.join("\n");
    }

    ageBandEl.addEventListener("change", function () {
      state.ageBand = ageBandEl.value;
      saveState();
      renderCalculationsOnly();
    });
    daytimeStudentEl.addEventListener("change", function () {
      state.daytimeStudent = daytimeStudentEl.checked;
      saveState();
      renderCalculationsOnly();
    });
    ytdPayEl.addEventListener("input", function () {
      state.ytdPay = Math.max(0, Number(ytdPayEl.value) || 0);
      saveState();
      renderCalculationsOnly();
    });
    ytdTransportEl.addEventListener("input", function () {
      state.ytdTransport = Math.max(0, Number(ytdTransportEl.value) || 0);
      saveState();
      renderCalculationsOnly();
    });
    breakOrderEl.addEventListener("change", function () {
      state.breakOrder = breakOrderEl.value;
      saveState();
      renderCalculationsOnly();
    });
    targetMonthEl.addEventListener("change", function () {
      state.targetMonth = targetMonthEl.value;
      saveState();
      renderCalculationsOnly();
    });

    addEmployerBtn.addEventListener("click", function () {
      if (state.employers.length >= 3) {
        return;
      }
      state.employers.push({
        name: "勤務先" + (state.employers.length + 1),
        baseWage: 1150,
        nightRate: 25,
        roundingUnit: 1,
        roundingMode: "down",
        cutoffDay: 31,
        breakRule: "auto"
      });
      saveAndRenderAll();
    });

    addShiftBtn.addEventListener("click", function () {
      state.shifts.push({
        employerIndex: 0,
        date: todayDateString(),
        startTime: "17:00",
        endTime: "22:00",
        breakMinutes: 0,
        transport: 500
      });
      saveAndRenderAll();
    });

    resetAllBtn.addEventListener("click", function () {
      state = createDefaultState();
      saveAndRenderAll();
      showFeedback("初期値にリセットしました。");
    });

    copySummaryBtn.addEventListener("click", async function () {
      const text = buildSummaryText();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          showFeedback("シミュレーション結果をコピーしました。");
          return;
        } catch (_err) {
          // Fallback below
        }
      }
      const temp = document.createElement("textarea");
      temp.value = text;
      temp.setAttribute("readonly", "");
      temp.style.position = "absolute";
      temp.style.left = "-9999px";
      document.body.appendChild(temp);
      temp.select();
      try {
        document.execCommand("copy");
        showFeedback("シミュレーション結果をコピーしました。");
      } catch (_err) {
        showFeedback("コピーに失敗しました。");
      }
      document.body.removeChild(temp);
    });

    exportCsvBtn.addEventListener("click", function () {
      const csv = buildCsvText();
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "parttime_pay_shifts.csv";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showFeedback("CSVファイルをダウンロードしました。");
    });

    saveAndRenderAll();
  }

  const exported = {
    parseTimeToMinutes: parseTimeToMinutes,
    splitNightMinutes: splitNightMinutes,
    computeAutoBreakMinutes: computeAutoBreakMinutes,
    deductBreak: deductBreak,
    applyRounding: applyRounding,
    calculateShiftPay: calculateShiftPay,
    isDateInPayCycle: isDateInPayCycle,
    getWallDefinitions: getWallDefinitions,
    calculateWalls: calculateWalls
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
  if (typeof document !== "undefined") {
    initBrowserApp();
  }
})(typeof window !== "undefined" ? window : globalThis);
