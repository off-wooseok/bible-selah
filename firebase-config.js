// =========================================================================
// Bible Selah · Firebase 웹 앱 설정 (Google 로그인 + Firestore 클라우드 동기화)
//
// 설정 방법:
// 1. https://console.firebase.google.com 에서 무료 프로젝트 생성
// 2. Authentication → Sign-in method → 'Google' 사용 설정
//    (Authentication → Settings → 승인된 도메인에 'off-wooseok.github.io' 추가)
// 3. Firestore Database 생성 후 firestore.rules 내용 붙여넣기
// 4. 프로젝트 설정(톱니바퀴) → 일반 → 내 앱(웹 </>) 추가 → firebaseConfig 값을 아래에 붙여넣기
//
// ※ 웹용 firebaseConfig는 공개되어도 안전한 앱 식별자이며,
//    실제 데이터 접근은 firestore.rules(로그인한 본인 UID만 허용)로 보호됩니다.
// =========================================================================
window.BIBLE_SELAH_FIREBASE_CONFIG = {
  apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: ""
};
