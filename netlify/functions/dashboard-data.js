// dashboard-data.js - 대시보드 데이터 조회 (신청 상태 + 크리에이터 배정 현황)

import { verifyToken, extractToken, buildCorsHeaders } from './jwt-utils.js' // CHANGED(2026-11-30): 숙소명 필터 제거로 sanitizeForFormula 미사용
// CHANGED: GRADE_INFO, MAX_RECORDS_OFFERS를 공통 상수 파일에서 import (중복 제거)
import { GRADE_INFO, MAX_RECORDS_OFFERS } from './shared-constants.js'

// CHANGED: S-2 - CORS 헤더를 buildCorsHeaders로 교체 (ALLOWED_ORIGIN 환경변수 지원)
const CORS_HEADERS = buildCorsHeaders('GET, OPTIONS')

// 유료 오퍼 신청 건 테이블명
const OFFER_TABLE = '유료 오퍼 신청 건'
// CHANGED(2026-11-30): 모집 폼 → 오퍼 링크 필드 (fldqOTpuPqziIXz6Y). 회차별 크리에이터 조회에 사용
const LINKED_OFFER_FIELD = '유료 오퍼 신청 인플루언서'
const RECORD_ID_PATTERN = /^rec[A-Za-z0-9]{14}$/

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: CORS_HEADERS })
}

/** 유료 오퍼 레코드 1건을 크리에이터 객체로 변환 */
function mapOfferToCreator(record) {
  const fields = record.fields

  // multipleLookupValues 타입은 배열로 반환되므로 첫 번째 요소 추출
  const gradeRaw = fields['등급화 (from 크리에이터 채널명 (크리에이터 명단)) (from 크리에이터 채널명(프리미엄 협찬 신청))']
  const gradeNumber = Array.isArray(gradeRaw) ? gradeRaw[0] ?? null : gradeRaw ?? null

  const channelUrlRaw = fields['채널 URL']
  const channelUrl = Array.isArray(channelUrlRaw) ? (channelUrlRaw[0] || null) : (channelUrlRaw || null)

  const gradeInfo = GRADE_INFO[gradeNumber] || null

  return {
    offerId: record.id,
    channelName: fields['크리에이터 채널명'] || '채널명 없음',
    channelUrl,
    grade: gradeNumber,
    gradeEmoji: gradeInfo?.emoji || '',
    gradeLabel: gradeInfo?.label || '미분류',
    checkInDate: fields['입실일'] || null,
    site: fields['입실 사이트'] || null,
    contentLink: null,
  }
}

export default async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('', { status: 200, headers: CORS_HEADERS })
  }

  if (request.method !== 'GET') {
    return jsonResponse({ error: 'Method not allowed' }, 405)
  }

  const API_KEY = process.env.AIRTABLE_API_KEY
  const BASE_ID = process.env.AIRTABLE_BASE_ID
  const JWT_SECRET = process.env.JWT_SECRET
  const FORM_TABLE = process.env.AIRTABLE_TABLE_ID || '캠지기 모집 폼'

  if (!API_KEY || !BASE_ID || !JWT_SECRET) {
    return jsonResponse({ error: '서버 환경변수가 설정되지 않았습니다.' }, 500)
  }

  // JWT 인증
  const token = extractToken(request) // CHANGED: M-1 - 로컬 extractToken 제거, 공통 유틸 사용
  if (!token) {
    return jsonResponse({ error: '인증 토큰이 필요합니다.' }, 401)
  }

  const verification = verifyToken(token, JWT_SECRET)
  if (!verification.valid) {
    return jsonResponse({ error: verification.error }, 401)
  }

  // CHANGED: JWT 구조 변경 대응 — premiumRecordIds 배열 + 하위 호환 (premiumRecordId, recordId)
  const { premiumRecordIds, premiumRecordId, recordId: legacyRecordId, accommodationName } = verification.payload
  const defaultRecordId = premiumRecordId || legacyRecordId

  if (!defaultRecordId && (!premiumRecordIds || premiumRecordIds.length === 0)) {
    return jsonResponse({ error: '프리미엄 대시보드 접근 권한이 없습니다.' }, 403)
  }

  // CHANGED: query param ?rid= 로 특정 신청 건 recordId 지정 가능
  const url = new URL(request.url)
  const requestedRecordId = url.searchParams.get('rid')

  let recordId
  if (requestedRecordId) {
    // 요청된 recordId가 JWT의 허용 목록에 포함되는지 검증
    const allowedIds = premiumRecordIds || [defaultRecordId].filter(Boolean)
    if (!allowedIds.includes(requestedRecordId)) {
      return jsonResponse({ error: '해당 신청 건에 대한 접근 권한이 없습니다.' }, 403)
    }
    recordId = requestedRecordId
  } else {
    recordId = defaultRecordId
  }

  try {
    // 캠지기 모집 폼 단건 조회 URL
    const formRecordUrl = `https://api.airtable.com/v0/${BASE_ID}/${encodeURIComponent(FORM_TABLE)}/${recordId}`

    // CHANGED(2026-11-30): 크리에이터 목록을 숙소명 대신 "이 신청 건에 연결된 오퍼"로 조회한다.
    //   숙소명으로 찾으면 같은 캠핑장이 재신청했을 때 지난 회차 크리에이터까지 섞여 보인다
    //   (예: 서산노을빛바다 2회차 화면에 1회차 홍뚜부부·캠퍼스타가 함께 표시됨).
    //   그래서 모집 폼 레코드를 먼저 읽고, 그 레코드의 링크 필드에 담긴 오퍼 레코드 ID만 가져온다.
    const formResponse = await fetch(formRecordUrl, { headers: { Authorization: `Bearer ${API_KEY}` } })

    if (!formResponse.ok) {
      return jsonResponse({ error: '신청 정보를 찾을 수 없습니다.' }, 404)
    }

    const formRecord = await formResponse.json()
    const formFields = formRecord.fields

    // 신청 상태 데이터 구성
    const applicationData = {
      accommodationName: formFields['숙소 이름을 적어주세요.'] || accommodationName,
      selectedBudget: formFields['선택 예산'] || '',
      selectedPlan: formFields['선택플랜'] || '',
      region: formFields['숙소 위치'] || '',
      representativeName: formFields['대표자명'] || '',
      phone: formFields['연락처'] || '',
      email: formFields['캠지기님 이메일'] || '',
      // CHANGED: 입금 확인 여부 및 실입금 필요 금액 추가
      paymentConfirmed: formFields['입금내역 확인'] === true,
      requiredPaymentAmount: formFields['실입금 필요 금액'] || null,
      // unitPrice 폴백은 **레거시 레코드 전용**이다.
      //   - 단가 필드가 아예 없던 시절(~2026-03)의 레코드에만 쓰이므로, 값도 그 시절 정가를 유지한다.
      //     현재 정가(파트너 150000 / 라이징 100000)로 올리면 옛 레코드에 실제보다 비싼 단가가 표시된다.
      //   - 미선택 등급은 submit.js가 0을 저장한다. `||`면 그 0이 폴백으로 바뀌므로 `??`로 0을 보존한다.
      //     (StatusCard는 requested > 0 인 등급만 렌더해 화면 영향은 없지만, 값의 의미를 흐리지 않는다.)
      crew: {
        icon: {
          requested: formFields['⭐️ 모집 희망 인원'] || 0,
          unitPrice: formFields['아이콘 크리에이터 협찬 제안 금액'] ?? 300000,
        },
        partner: {
          requested: formFields['✔️ 모집 인원'] || 0,
          unitPrice: formFields['파트너 크리에이터 협찬 제안 금액'] ?? 100000,
        },
        rising: {
          requested: formFields['🔥 모집 인원'] || 0,
          unitPrice: formFields['라이징 협찬 제안 금액'] ?? 50000,
        },
      },
      notes: formFields['비고'] || '',
    }

    // CHANGED: 팔로워 쿠폰 이벤트 조건 read (캠지기 모집 폼 통합 레코드 기준)
    // 신청 시점엔 dates 비어있고 일수만 채워짐 → 매칭 후 운영자가 dates 입력. 둘 다 전달.
    const couponEvent = {
      active: formFields['쿠폰이벤트희망'] === true,
      discount: formFields['할인 금액'] || 0,
      couponApplyDays: formFields['쿠폰 적용 요일'] || '',
      couponPerCreator: formFields['인당 팔로워 쿠폰'] || 0,
      totalFollowerCoupon: formFields['총 팔로워 쿠폰 수'] || 0,
      visitPeriodDays: formFields['방문 가능 기간(일수)'] || null,
      couponPeriodDays: formFields['쿠폰 유효 기간(일수)'] || null,
      visitStartDate: formFields['크리에이터 방문 가능 시작일'] || null,
      visitEndDate: formFields['크리에이터 방문 가능 종료일'] || null,
      couponStartDate: formFields['쿠폰 유효 시작일'] || null,
      couponEndDate: formFields['쿠폰 유효 종료일'] || null,
    }

    // CHANGED: 배정 인원을 캠지기 모집 폼의 카운트 필드에서 직접 읽음 (유료 오퍼 테이블 조회 제거)
    const assignedByGrade = {
      icon: formFields['아이콘 크리에이터 신청 수'] || 0,
      partner: formFields['파트너 크리에이터 신청 수'] || 0,
      rising: formFields['라이징 크리에이터 신청 수'] || 0,
    }

    // CHANGED(2026-10-14): 부분 환불은 모집 인원을 줄이지 않고 '⭐️/✔️/🔥 환불 인원'에 기록한다.
    //   진행률의 목표는 환불한 자리를 뺀 인원이어야 한다 — 안 빼면 환불한 자리가 "모집 중"으로 보인다.
    //   결제 내역(StatusCard)은 원래 모집 인원 그대로 둔다(실제로 결제한 구성이므로).
    const refundedByGrade = {
      icon: formFields['⭐️ 환불 인원'] || 0,
      partner: formFields['✔️ 환불 인원'] || 0,
      rising: formFields['🔥 환불 인원'] || 0,
    }
    const recruitTarget = (grade) =>
      Math.max(0, applicationData.crew[grade].requested - refundedByGrade[grade])

    const recruitment = {
      icon: {
        requested: recruitTarget('icon'),
        assigned: assignedByGrade.icon,
        refunded: refundedByGrade.icon,
      },
      partner: {
        requested: recruitTarget('partner'),
        assigned: assignedByGrade.partner,
        refunded: refundedByGrade.partner,
      },
      rising: {
        requested: recruitTarget('rising'),
        assigned: assignedByGrade.rising,
        refunded: refundedByGrade.rising,
      },
    }

    const totalRequested =
      recruitment.icon.requested +
      recruitment.partner.requested +
      recruitment.rising.requested
    const totalAssigned =
      recruitment.icon.assigned +
      recruitment.partner.assigned +
      recruitment.rising.assigned

    // 환불 가능 여부: 전체 모집 완료 전에만 가능
    const isFullyRecruited = totalAssigned >= totalRequested && totalRequested > 0
    const canRefund = !isFullyRecruited

    // CHANGED(2026-11-30): 이 신청 건에 연결된 오퍼만 조회 (조회 실패 시 빈 배열로 graceful degradation)
    //   Link 필드는 filterByFormula에서 레코드 ID로 거를 수 없으므로(표시값으로 평가됨),
    //   모집 폼 쪽 링크 배열에서 ID를 꺼내 RECORD_ID()로 조회한다.
    const linkedOfferIds = (formFields[LINKED_OFFER_FIELD] || [])
      .filter((id) => typeof id === 'string' && RECORD_ID_PATTERN.test(id))
      .slice(0, MAX_RECORDS_OFFERS)
    let creators = []
    if (linkedOfferIds.length > 0) {
      try {
        const idClause = linkedOfferIds.map((id) => `RECORD_ID()='${id}'`).join(',')
        const offerFilter = encodeURIComponent(`AND(OR(${idClause}),{예약 취소/변경}!='취소')`)
        const offerFieldsQuery = [
          '크리에이터 채널명',
          '등급화 (from 크리에이터 채널명 (크리에이터 명단)) (from 크리에이터 채널명(프리미엄 협찬 신청))',
          '채널 URL',
          '입실일',
          '입실 사이트',
        ].map(f => 'fields%5B%5D=' + encodeURIComponent(f)).join('&')
        const offerUrl =
          `https://api.airtable.com/v0/${BASE_ID}/${encodeURIComponent(OFFER_TABLE)}` +
          `?filterByFormula=${offerFilter}&${offerFieldsQuery}&maxRecords=${MAX_RECORDS_OFFERS}`
        const offerResponse = await fetch(offerUrl, { headers: { Authorization: `Bearer ${API_KEY}` } })
        if (offerResponse.ok) {
          const offerData = await offerResponse.json()
          // 최근 신청한 크리에이터가 위로 오도록 정렬
          creators = (offerData.records || [])
            .slice()
            .sort((a, b) => String(b.createdTime || '').localeCompare(String(a.createdTime || '')))
            .map(mapOfferToCreator)
        } else {
          console.error(`[dashboard-data] 오퍼 조회 실패: ${offerResponse.status}`)
        }
      } catch (offerError) {
        console.error('[dashboard-data] 오퍼 조회 에러:', offerError.message)
      }
    }

    return jsonResponse({
      success: true,
      application: applicationData,
      recruitment,
      totalRequested,
      totalAssigned,
      creators,
      canRefund,
      isFullyRecruited,
      couponEvent,
    })
  } catch (error) {
    return jsonResponse({ error: error.message }, 500)
  }
}

export const config = {
  path: '/api/dashboard/data',
}
