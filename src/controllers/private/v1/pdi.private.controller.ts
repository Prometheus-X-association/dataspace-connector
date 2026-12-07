import { Request, Response, NextFunction } from 'express';
import { restfulResponse } from '../../../libs/api/RESTfulResponse';
import { getConsentUri } from '../../../libs/loaders/configuration';
import { urlChecker } from '../../../utils/urlChecker';
import { User } from '../../../utils/types/user';
import { consentServiceGetPdiTicket } from '../../../libs/third-party/consent';

/**
 * Get the Iframe url.
 * The url only carries a single-use ticket obtained server-side from the consent manager: no participant token, no user identifier.
 */
export const getIframeURL = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const { privacyNoticeId, userId } = req.query;

        if (
            typeof userId !== 'string' ||
            !userId ||
            (privacyNoticeId !== undefined &&
                typeof privacyNoticeId !== 'string')
        ) {
            return restfulResponse(res, 400, {
                error: 'Invalid userId or privacyNoticeId',
            });
        }

        const user = await User.findOne({ internalID: userId }).lean();

        if (!user?.userIdentifier) {
            return restfulResponse(res, 404, { error: 'User not found' });
        }

        const ticket = await consentServiceGetPdiTicket(
            String(user.userIdentifier)
        );

        return restfulResponse(res, 200, {
            url: urlChecker(
                await getConsentUri(),
                `consents/pdi/iframe?ticket=${encodeURIComponent(ticket)}${
                    typeof privacyNoticeId === 'string' && privacyNoticeId
                        ? `&privacyNoticeId=${encodeURIComponent(
                              privacyNoticeId
                          )}`
                        : ''
                }`
            ),
        });
    } catch (err) {
        next(err);
    }
};
