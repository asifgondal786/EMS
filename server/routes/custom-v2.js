const asyncRouter = require('../async-router');
const router = asyncRouter();

router.use(require('./custom-v2/field-files'));
router.use(require('./custom-v2/records'));
router.use(require('./custom-v2/fields-trades'));
router.use(require('./custom-v2/configuration'));
router.use(require('./custom-v2/rules-views'));

module.exports = router;
